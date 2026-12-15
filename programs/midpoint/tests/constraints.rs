//! Account-substitution suites: for every `has_one`, `token::mint`,
//! `token::authority`, `token::token_program`, `seeds` and `address`
//! constraint, one test case swaps exactly that one account (plus whatever
//! the swap needs to stay consistent elsewhere) and asserts the exact error.
//! Deleting any one constraint from the program makes its case fail: either
//! the transaction goes through or a different, later check catches it.
//!
//! The four cases that would otherwise open a full-escrow theft path have
//! their own named tests and also check that nothing moved.

mod common;

use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_spl::token::spl_token;
use anchor_spl::token_2022::spl_token_2022;
use common::*;
use midpoint::errors::MidpointError;
use midpoint::state::DealStatus;
use solana_signer::Signer;

const AMOUNT: u64 = 1_000 * 1_000_000; // 1,000 tokens, 6 decimals
const PAY: u64 = 1_000 * 1_000_000; // at $1
const FUNDS: u64 = 10_000 * 1_000_000;

use AnchorErrorCode::{
    ConstraintAddress, ConstraintHasOne, ConstraintSeeds, ConstraintTokenMint,
    ConstraintTokenOwner, ConstraintTokenTokenProgram, InvalidProgramId,
};

/// Expected failure of one case.
#[derive(Clone, Copy, Debug)]
enum Want {
    Anchor(AnchorErrorCode),
    Midpoint(MidpointError),
}

impl Want {
    fn code(self) -> u32 {
        match self {
            Want::Anchor(e) => anchor_code(e),
            Want::Midpoint(e) => code(e),
        }
    }
}

#[track_caller]
fn expect(label: &str, res: &TxResult, want: Want) {
    assert_code(res, want.code(), &format!("{label}: {want:?}"));
}

// ---------------------------------------------------------------------------
// take and cancel
// ---------------------------------------------------------------------------

struct DealCase {
    env: Env,
    d: DealSetup,
    deal: Pubkey,
    b: BuyerSetup,
}

impl DealCase {
    fn new() -> Self {
        let mut env = Env::new();
        let d = env.seller_with(MintSpec::classic(6), AMOUNT);
        let p = DealParams::new(env.now(), AMOUNT, 900 * USDC);
        assert_ok(&env.create_deal(&d, &p));
        let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
        let b = env.buyer_for(&d, FUNDS);
        Self { env, d, deal, b }
    }

    /// A correctly signed attestation, then `take` with `edit` applied.
    fn take(&mut self, edit: impl FnOnce(&mut midpoint::accounts::Take)) -> TxResult {
        let args = self.env.args(ONE_USD_E18);
        let verify = ed25519_ix(&self.env.attester, &self.env.message_for(&self.deal, &args));
        let take = self
            .env
            .take_ix_with(&self.d, &self.deal, &self.b, PAY, &args, edit);
        let buyer = self.b.buyer.insecure_clone();
        self.env.send(&[verify, take], &[&buyer])
    }

    fn cancel(&mut self, edit: impl FnOnce(&mut midpoint::accounts::Cancel)) -> TxResult {
        let ix = self.env.cancel_ix_with(&self.d, &self.deal, edit);
        let seller = self.d.seller.insecure_clone();
        self.env.send(&[ix], &[&seller])
    }

    #[track_caller]
    fn assert_untouched(&self) {
        assert_eq!(self.env.token_balance(&vault_pda(&self.deal)), AMOUNT);
        assert_eq!(self.env.token_balance(&self.b.usdc), FUNDS);
        assert_eq!(self.env.deal(&self.deal).status, DealStatus::Open);
    }

    /// Another mint with no authorities, and a token account of it for `owner`.
    fn other_mint_account(&mut self, owner: &Pubkey) -> (Pubkey, Pubkey) {
        let mint = self.env.create_mint(MintSpec {
            revoke_mint_authority: false,
            ..MintSpec::classic(6)
        });
        let acct = self.env.token_account_with(&mint, owner, AMOUNT);
        self.env.revoke_mint_authority(&mint);
        (mint.key, acct)
    }
}

/// The theft M2 names first: the buyer names themself as the seller, so the
/// payment would go back to the buyer and the vault's tokens to the buyer.
#[test]
fn take_rejects_a_substituted_seller() {
    let mut c = DealCase::new();
    let attacker = c.b.buyer.pubkey();
    let attacker_usdc = c.env.usdc_account_with(&attacker, 0);
    let res = c.take(|a| {
        a.seller = attacker;
        a.seller_usdc = attacker_usdc;
    });
    expect("take: has_one seller", &res, Want::Anchor(ConstraintHasOne));
    c.assert_untouched();
    assert_eq!(c.env.token_balance(&c.b.tokens), 0);
}

type Case<A> = (&'static str, Box<dyn FnOnce(&mut A)>, Want);

fn case<A>(label: &'static str, edit: impl FnOnce(&mut A) + 'static, want: Want) -> Case<A> {
    (label, Box::new(edit), want)
}

const USDC_KEY: Pubkey = midpoint::constants::USDC_MINT;

#[test]
fn take_rejects_every_substituted_account() {
    let mut c = DealCase::new();
    let buyer = c.b.buyer.pubkey();
    let seller = c.d.seller.pubkey();
    let mint = c.d.mint.key;
    let config_copy = c.env.clone_to_new_address(&config_pda());
    let deal_copy = c.env.clone_to_new_address(&c.deal);
    let vault_copy = c.env.clone_to_new_address(&vault_pda(&c.deal));
    let (other_mint, buyer_other_tokens) = c.other_mint_account(&buyer);
    let stranger = Pubkey::new_unique();
    let stranger_tokens = c.env.create_token_account(&c.d.mint, &stranger);
    let buyer_usdc_2 = c.env.usdc_account_with(&buyer, FUNDS);
    let buyer_tokens_2 = c.env.create_token_account(&c.d.mint, &buyer);
    let seller_usdc_2 = c.env.usdc_account_with(&seller, 0);
    let t22_buyer_tokens = c.env.fake_token_account(spl_token_2022::ID, mint, buyer, 0);
    let t22_buyer_usdc = c
        .env
        .fake_token_account(spl_token_2022::ID, USDC_KEY, buyer, FUNDS);
    let t22_seller_usdc = c
        .env
        .fake_token_account(spl_token_2022::ID, USDC_KEY, seller, 0);
    let fake_usdc = c.env.create_mint(MintSpec::classic(6)).key;
    let seller_tokens = c.d.seller_tokens;

    use midpoint::accounts::Take as A;
    let cases: Vec<Case<A>> = vec![
        case(
            "config seeds",
            move |a: &mut A| a.config = config_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "deal seeds",
            move |a: &mut A| a.deal = deal_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "deal has_one token_mint",
            move |a: &mut A| {
                a.token_mint = other_mint;
                a.buyer_token_account = buyer_other_tokens;
            },
            Want::Anchor(ConstraintHasOne),
        ),
        case(
            "vault seeds",
            move |a: &mut A| a.vault = vault_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "buyer_token_account token::mint",
            move |a: &mut A| a.buyer_token_account = buyer_usdc_2,
            Want::Anchor(ConstraintTokenMint),
        ),
        case(
            "buyer_token_account token::authority",
            move |a: &mut A| a.buyer_token_account = stranger_tokens,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "buyer_token_account token::token_program",
            move |a: &mut A| a.buyer_token_account = t22_buyer_tokens,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "usdc_mint address",
            move |a: &mut A| a.usdc_mint = fake_usdc,
            Want::Midpoint(MidpointError::InvalidUsdcMint),
        ),
        case(
            "buyer_usdc token::mint",
            move |a: &mut A| a.buyer_usdc = buyer_tokens_2,
            Want::Anchor(ConstraintTokenMint),
        ),
        case(
            "buyer_usdc token::authority",
            move |a: &mut A| a.buyer_usdc = seller_usdc_2,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "buyer_usdc token::token_program",
            move |a: &mut A| a.buyer_usdc = t22_buyer_usdc,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "seller_usdc token::mint",
            move |a: &mut A| a.seller_usdc = seller_tokens,
            Want::Anchor(ConstraintTokenMint),
        ),
        case(
            "seller_usdc token::authority",
            move |a: &mut A| a.seller_usdc = buyer_usdc_2,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "seller_usdc token::token_program",
            move |a: &mut A| a.seller_usdc = t22_seller_usdc,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            // With a matching Token-2022 account, so the token account's own
            // token_program check passes and the address rule is what fails.
            "token_program address",
            move |a: &mut A| {
                a.token_program = spl_token_2022::ID;
                a.buyer_token_account = t22_buyer_tokens;
            },
            Want::Midpoint(MidpointError::UnsupportedTokenProgram),
        ),
        case(
            "usdc_token_program",
            |a: &mut A| a.usdc_token_program = spl_token_2022::ID,
            Want::Anchor(InvalidProgramId),
        ),
        case(
            "instructions address",
            move |a: &mut A| a.instructions = config_copy,
            Want::Anchor(ConstraintAddress),
        ),
    ];
    for (label, edit, want) in cases {
        let res = c.take(edit);
        expect(label, &res, want);
        c.assert_untouched();
    }
}

#[test]
fn cancel_rejects_every_substituted_account() {
    let mut c = DealCase::new();
    let seller = c.d.seller.pubkey();
    let mint = c.d.mint.key;
    let deal_copy = c.env.clone_to_new_address(&c.deal);
    let vault_copy = c.env.clone_to_new_address(&vault_pda(&c.deal));
    let (other_mint, seller_other_tokens) = c.other_mint_account(&seller);
    let t22_seller_tokens = c
        .env
        .fake_token_account(spl_token_2022::ID, mint, seller, 0);
    let (seller_usdc, buyer_tokens) = (c.d.seller_usdc, c.b.tokens);

    use midpoint::accounts::Cancel as A;
    let cases: Vec<Case<A>> = vec![
        case(
            "deal seeds",
            move |a: &mut A| a.deal = deal_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "deal has_one token_mint",
            move |a: &mut A| {
                a.token_mint = other_mint;
                a.seller_token_account = seller_other_tokens;
            },
            Want::Anchor(ConstraintHasOne),
        ),
        case(
            "vault seeds",
            move |a: &mut A| a.vault = vault_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "seller_token_account token::mint",
            move |a: &mut A| a.seller_token_account = seller_usdc,
            Want::Anchor(ConstraintTokenMint),
        ),
        // The seller cancels but sends the tokens to someone else's account.
        case(
            "seller_token_account token::authority",
            move |a: &mut A| a.seller_token_account = buyer_tokens,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "seller_token_account token::token_program",
            move |a: &mut A| a.seller_token_account = t22_seller_tokens,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "token_program address",
            move |a: &mut A| {
                a.token_program = spl_token_2022::ID;
                a.seller_token_account = t22_seller_tokens;
            },
            Want::Midpoint(MidpointError::UnsupportedTokenProgram),
        ),
    ];
    for (label, edit, want) in cases {
        let res = c.cancel(edit);
        expect(label, &res, want);
        c.assert_untouched();
    }

    // has_one seller: someone else signs as the seller, to their own account.
    let intruder = c.env.funded();
    let intruder_tokens = c.env.create_token_account(&c.d.mint, &intruder.pubkey());
    let ix = c.env.cancel_ix_with(&c.d, &c.deal, |a| {
        a.seller = intruder.pubkey();
        a.seller_token_account = intruder_tokens;
    });
    expect(
        "deal has_one seller",
        &c.env.send(&[ix], &[&intruder]),
        Want::Anchor(ConstraintHasOne),
    );
    c.assert_untouched();
}

#[test]
fn create_deal_rejects_every_substituted_account() {
    let mut env = Env::new();
    let d = env.seller_with(MintSpec::classic(6), AMOUNT);
    let seller = d.seller.pubkey();
    let p = DealParams::new(env.now(), AMOUNT, USDC_UNITS);
    let config_copy = env.clone_to_new_address(&config_pda());
    let other_deal = deal_pda(&seller, p.deal_id + 1);
    let other_vault = vault_pda(&other_deal);
    let seller_usdc = d.seller_usdc;
    let stranger = env.funded();
    let stranger_tokens = env.token_account_with(&d.mint, &stranger.pubkey(), 0);
    let t22_seller_tokens = env.fake_token_account(spl_token_2022::ID, d.mint.key, seller, AMOUNT);

    use midpoint::accounts::CreateDeal as A;
    let cases: Vec<Case<A>> = vec![
        case(
            "config seeds",
            move |a: &mut A| a.config = config_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "deal seeds",
            move |a: &mut A| a.deal = other_deal,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "vault seeds",
            move |a: &mut A| a.vault = other_vault,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "seller_token_account token::mint",
            move |a: &mut A| a.seller_token_account = seller_usdc,
            Want::Anchor(ConstraintTokenMint),
        ),
        case(
            "seller_token_account token::authority",
            move |a: &mut A| a.seller_token_account = stranger_tokens,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "seller_token_account token::token_program",
            move |a: &mut A| a.seller_token_account = t22_seller_tokens,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "token_program address",
            move |a: &mut A| {
                a.token_program = spl_token_2022::ID;
                a.seller_token_account = t22_seller_tokens;
            },
            Want::Midpoint(MidpointError::UnsupportedTokenProgram),
        ),
        case(
            "system_program",
            |a: &mut A| a.system_program = spl_token::ID,
            Want::Anchor(InvalidProgramId),
        ),
    ];
    for (label, edit, want) in cases {
        let ix = env.create_deal_ix_with(&d, &p, edit);
        let signer = d.seller.insecure_clone();
        expect(label, &env.send(&[ix], &[&signer]), want);
        assert!(!env.exists(&deal_pda(&seller, p.deal_id)));
        assert_eq!(env.token_balance(&d.seller_tokens), AMOUNT);
    }
}

const USDC_UNITS: u64 = 1_000_000;

// ---------------------------------------------------------------------------
// fill_bid, cancel_bid and create_bid
// ---------------------------------------------------------------------------

struct BidCase {
    env: Env,
    s: BidSetup,
    bid: Pubkey,
    f: FillerSetup,
    /// A second seller holding the bid's token.
    other: FillerSetup,
}

const ESCROW: u64 = 1_200 * 1_000_000;

impl BidCase {
    fn new() -> Self {
        let mut env = Env::new();
        let s = env.bidder_with(MintSpec::classic(6), FUNDS);
        let f = env.filler_for(&s, AMOUNT);
        let other = env.filler_for(&s, AMOUNT);
        env.seal(&s);
        let p = BidParams::new(env.now(), AMOUNT, ESCROW);
        assert_ok(&env.create_bid(&s, &p));
        let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);
        Self {
            env,
            s,
            bid,
            f,
            other,
        }
    }

    fn fill(&mut self, edit: impl FnOnce(&mut midpoint::accounts::FillBid)) -> TxResult {
        let args = self.env.args(ONE_USD_E18);
        let verify = ed25519_ix(
            &self.env.attester,
            &self.env.bid_message_for(&self.bid, &args),
        );
        let fill = self
            .env
            .fill_bid_ix_with(&self.s, &self.bid, &self.f, 0, &args, edit);
        let seller = self.f.seller.insecure_clone();
        self.env.send(&[verify, fill], &[&seller])
    }

    fn cancel(&mut self, edit: impl FnOnce(&mut midpoint::accounts::CancelBid)) -> TxResult {
        let ix = self.env.cancel_bid_ix_with(&self.s, &self.bid, edit);
        let buyer = self.s.buyer.insecure_clone();
        self.env.send(&[ix], &[&buyer])
    }

    #[track_caller]
    fn assert_untouched(&self) {
        assert_eq!(self.env.token_balance(&bid_vault_pda(&self.bid)), ESCROW);
        assert_eq!(self.env.token_balance(&self.f.tokens), AMOUNT);
        assert_eq!(self.env.token_balance(&self.f.usdc), 0);
        assert_eq!(self.env.token_balance(&self.s.buyer_tokens), 0);
        assert_eq!(self.env.bid(&self.bid).status, DealStatus::Open);
    }
}

/// M2: the seller names themself as the buyer, so the tokens, the payment and
/// the refund would all land with the seller.
#[test]
fn fill_bid_rejects_a_substituted_buyer() {
    let mut c = BidCase::new();
    let attacker = c.f.seller.pubkey();
    let attacker_tokens = c.env.create_token_account(&c.s.mint, &attacker);
    let attacker_usdc = c.env.usdc_account_with(&attacker, 0);
    let res = c.fill(|a| {
        a.buyer = attacker;
        a.buyer_token_account = attacker_tokens;
        a.buyer_usdc = attacker_usdc;
    });
    expect(
        "fill_bid: has_one buyer",
        &res,
        Want::Anchor(ConstraintHasOne),
    );
    c.assert_untouched();
    assert_eq!(c.env.token_balance(&attacker_usdc), 0);
}

/// M2: the seller delivers the tokens to their own second account and still
/// collects the payment.
#[test]
fn fill_bid_rejects_a_buyer_token_account_of_another_owner() {
    let mut c = BidCase::new();
    let attacker_tokens = c.env.create_token_account(&c.s.mint, &c.f.seller.pubkey());
    let res = c.fill(|a| a.buyer_token_account = attacker_tokens);
    expect(
        "fill_bid: buyer_token_account token::authority",
        &res,
        Want::Anchor(ConstraintTokenOwner),
    );
    c.assert_untouched();
    assert_eq!(c.env.token_balance(&attacker_tokens), 0);
}

/// S17: `fill_bid` pays into the buyer's associated accounts only. A token
/// account the buyer owns but that is not their associated one (which their
/// wallet may not show) is refused, for the tokens and for the USDC refund.
#[test]
fn fill_bid_refuses_buyer_accounts_that_are_not_associated() {
    let mut c = BidCase::new();
    let buyer = c.s.buyer.pubkey();
    let other_tokens = c.env.create_token_account(&c.s.mint, &buyer);
    let other_usdc = c.env.usdc_account_with(&buyer, 0);
    for (label, tokens, usdc) in [
        ("buyer_token_account", other_tokens, c.s.buyer_usdc),
        ("buyer_usdc", c.s.buyer_tokens, other_usdc),
    ] {
        let res = c.fill(|a| {
            a.buyer_token_account = tokens;
            a.buyer_usdc = usdc;
        });
        expect(
            &format!("fill_bid: {label} not associated"),
            &res,
            Want::Midpoint(MidpointError::NotAssociatedTokenAccount),
        );
        c.assert_untouched();
    }
    assert_eq!(c.env.token_balance(&other_tokens), 0);
}

/// S17: `take` pays the seller into their associated USDC account only.
#[test]
fn take_refuses_a_seller_usdc_account_that_is_not_associated() {
    let mut c = DealCase::new();
    let seller = c.d.seller.pubkey();
    let other_usdc = c.env.usdc_account_with(&seller, 0);
    let res = c.take(|a| a.seller_usdc = other_usdc);
    expect(
        "take: seller_usdc not associated",
        &res,
        Want::Midpoint(MidpointError::NotAssociatedTokenAccount),
    );
    c.assert_untouched();
    assert_eq!(c.env.token_balance(&other_usdc), 0);
}

/// Rewrites the owner field of a vault's token state (bytes 32..64).
fn forge_vault_owner(env: &mut Env, vault: &Pubkey, owner: &Pubkey) {
    let mut account = env.svm.get_account(vault).unwrap();
    account.data[32..64].copy_from_slice(owner.as_ref());
    env.svm.set_account(*vault, account).unwrap();
}

/// S19: `vault_balance` checks the vault's owner is the deal or bid PDA.
/// Unreachable on-chain (only the program can create the vault, and only the
/// PDA could change its owner), so the state is forged here to pin the check:
/// every instruction that reads a vault refuses one owned by anyone else.
#[test]
fn forged_vault_with_another_owner_is_refused() {
    let stranger = Pubkey::new_unique();

    let mut c = DealCase::new();
    forge_vault_owner(&mut c.env, &vault_pda(&c.deal), &stranger);
    let res = c.take(|_| {});
    expect(
        "take: vault owner",
        &res,
        Want::Anchor(ConstraintTokenOwner),
    );
    let res = c.cancel(|_| {});
    expect(
        "cancel: vault owner",
        &res,
        Want::Anchor(ConstraintTokenOwner),
    );
    assert_eq!(c.env.deal(&c.deal).status, DealStatus::Open);

    let mut c = BidCase::new();
    forge_vault_owner(&mut c.env, &bid_vault_pda(&c.bid), &stranger);
    let res = c.fill(|_| {});
    expect(
        "fill_bid: vault owner",
        &res,
        Want::Anchor(ConstraintTokenOwner),
    );
    let res = c.cancel(|_| {});
    expect(
        "cancel_bid: vault owner",
        &res,
        Want::Anchor(ConstraintTokenOwner),
    );
    assert_eq!(c.env.bid(&c.bid).status, DealStatus::Open);
}

/// M2: a stranger cancels someone else's bid into their own USDC account.
#[test]
fn cancel_bid_rejects_a_stranger() {
    let mut c = BidCase::new();
    let stranger = c.env.funded();
    let stranger_usdc = c.env.usdc_account_with(&stranger.pubkey(), 0);
    let ix = c.env.cancel_bid_ix_with(&c.s, &c.bid, |a| {
        a.buyer = stranger.pubkey();
        a.buyer_usdc = stranger_usdc;
    });
    expect(
        "cancel_bid: has_one buyer",
        &c.env.send(&[ix], &[&stranger]),
        Want::Anchor(ConstraintHasOne),
    );
    c.assert_untouched();
    assert_eq!(c.env.token_balance(&stranger_usdc), 0);
}

#[test]
fn fill_bid_rejects_every_substituted_account() {
    let mut c = BidCase::new();
    let buyer = c.s.buyer.pubkey();
    let seller = c.f.seller.pubkey();
    let mint = c.s.mint.key;
    let config_copy = c.env.clone_to_new_address(&config_pda());
    let bid_copy = c.env.clone_to_new_address(&c.bid);
    let vault_copy = c.env.clone_to_new_address(&bid_vault_pda(&c.bid));
    // A worthless mint the seller holds, and an account of it for the buyer.
    let junk = c.env.create_mint(MintSpec {
        revoke_mint_authority: false,
        ..MintSpec::classic(6)
    });
    let seller_junk = c.env.token_account_with(&junk, &seller, AMOUNT);
    let buyer_junk = c.env.create_token_account(&junk, &buyer);
    c.env.revoke_mint_authority(&junk);
    let junk = junk.key;
    let t22_seller_tokens = c
        .env
        .fake_token_account(spl_token_2022::ID, mint, seller, AMOUNT);
    let t22_buyer_tokens = c.env.fake_token_account(spl_token_2022::ID, mint, buyer, 0);
    let t22_seller_usdc = c
        .env
        .fake_token_account(spl_token_2022::ID, USDC_KEY, seller, 0);
    let t22_buyer_usdc = c
        .env
        .fake_token_account(spl_token_2022::ID, USDC_KEY, buyer, 0);
    let fake_usdc = c.env.create_mint(MintSpec::classic(6)).key;
    // Fresh accounts, so no case passes the same account twice.
    let seller_usdc_2 = c.env.usdc_account_with(&seller, 0);
    let seller_tokens_2 = c.env.create_token_account(&c.s.mint, &seller);
    let buyer_usdc_2 = c.env.usdc_account_with(&buyer, 0);
    let buyer_tokens_2 = c.env.create_token_account(&c.s.mint, &buyer);
    let other_tokens = c.other.tokens;

    use midpoint::accounts::FillBid as A;
    let cases: Vec<Case<A>> = vec![
        case(
            "config seeds",
            move |a: &mut A| a.config = config_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "bid seeds",
            move |a: &mut A| a.bid = bid_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        // Worthless tokens for real USDC.
        case(
            "bid has_one token_mint",
            move |a: &mut A| {
                a.token_mint = junk;
                a.seller_token_account = seller_junk;
                a.buyer_token_account = buyer_junk;
            },
            Want::Anchor(ConstraintHasOne),
        ),
        case(
            "vault seeds",
            move |a: &mut A| a.vault = vault_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "seller_token_account token::mint",
            move |a: &mut A| a.seller_token_account = seller_usdc_2,
            Want::Anchor(ConstraintTokenMint),
        ),
        case(
            "seller_token_account token::authority",
            move |a: &mut A| a.seller_token_account = other_tokens,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "seller_token_account token::token_program",
            move |a: &mut A| a.seller_token_account = t22_seller_tokens,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "buyer_token_account token::mint",
            move |a: &mut A| a.buyer_token_account = buyer_usdc_2,
            Want::Anchor(ConstraintTokenMint),
        ),
        case(
            "buyer_token_account token::token_program",
            move |a: &mut A| a.buyer_token_account = t22_buyer_tokens,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "usdc_mint address",
            move |a: &mut A| a.usdc_mint = fake_usdc,
            Want::Midpoint(MidpointError::InvalidUsdcMint),
        ),
        case(
            "seller_usdc token::mint",
            move |a: &mut A| a.seller_usdc = seller_tokens_2,
            Want::Anchor(ConstraintTokenMint),
        ),
        case(
            "seller_usdc token::authority",
            move |a: &mut A| a.seller_usdc = buyer_usdc_2,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "seller_usdc token::token_program",
            move |a: &mut A| a.seller_usdc = t22_seller_usdc,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "buyer_usdc token::mint",
            move |a: &mut A| a.buyer_usdc = buyer_tokens_2,
            Want::Anchor(ConstraintTokenMint),
        ),
        // The refund redirected to the seller.
        case(
            "buyer_usdc token::authority",
            move |a: &mut A| a.buyer_usdc = seller_usdc_2,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "buyer_usdc token::token_program",
            move |a: &mut A| a.buyer_usdc = t22_buyer_usdc,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "token_program address",
            move |a: &mut A| {
                a.token_program = spl_token_2022::ID;
                a.seller_token_account = t22_seller_tokens;
                a.buyer_token_account = t22_buyer_tokens;
            },
            Want::Midpoint(MidpointError::UnsupportedTokenProgram),
        ),
        case(
            "usdc_token_program",
            |a: &mut A| a.usdc_token_program = spl_token_2022::ID,
            Want::Anchor(InvalidProgramId),
        ),
        case(
            "instructions address",
            move |a: &mut A| a.instructions = config_copy,
            Want::Anchor(ConstraintAddress),
        ),
    ];
    for (label, edit, want) in cases {
        let res = c.fill(edit);
        expect(label, &res, want);
        c.assert_untouched();
    }
}

#[test]
fn cancel_bid_rejects_every_substituted_account() {
    let mut c = BidCase::new();
    let buyer = c.s.buyer.pubkey();
    let bid_copy = c.env.clone_to_new_address(&c.bid);
    let vault_copy = c.env.clone_to_new_address(&bid_vault_pda(&c.bid));
    let fake_usdc = c.env.create_mint(MintSpec::classic(6)).key;
    let t22_buyer_usdc = c
        .env
        .fake_token_account(spl_token_2022::ID, USDC_KEY, buyer, 0);
    let (buyer_tokens, seller_usdc) = (c.s.buyer_tokens, c.f.usdc);

    use midpoint::accounts::CancelBid as A;
    let cases: Vec<Case<A>> = vec![
        case(
            "bid seeds",
            move |a: &mut A| a.bid = bid_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "vault seeds",
            move |a: &mut A| a.vault = vault_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "usdc_mint address",
            move |a: &mut A| a.usdc_mint = fake_usdc,
            Want::Midpoint(MidpointError::InvalidUsdcMint),
        ),
        case(
            "buyer_usdc token::mint",
            move |a: &mut A| a.buyer_usdc = buyer_tokens,
            Want::Anchor(ConstraintTokenMint),
        ),
        // The buyer's refund sent to someone else's account.
        case(
            "buyer_usdc token::authority",
            move |a: &mut A| a.buyer_usdc = seller_usdc,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "buyer_usdc token::token_program",
            move |a: &mut A| a.buyer_usdc = t22_buyer_usdc,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "usdc_token_program",
            |a: &mut A| a.usdc_token_program = spl_token_2022::ID,
            Want::Anchor(InvalidProgramId),
        ),
    ];
    for (label, edit, want) in cases {
        let res = c.cancel(edit);
        expect(label, &res, want);
        c.assert_untouched();
    }
}

#[test]
fn create_bid_rejects_every_substituted_account() {
    let mut env = Env::new();
    let s = env.bidder_with(MintSpec::classic(6), FUNDS);
    env.seal(&s);
    let buyer = s.buyer.pubkey();
    let p = BidParams::new(env.now(), AMOUNT, ESCROW);
    let config_copy = env.clone_to_new_address(&config_pda());
    let other_bid = bid_pda(&buyer, p.bid_id + 1);
    let other_vault = bid_vault_pda(&other_bid);
    let fake_usdc = env.create_mint(MintSpec::classic(6)).key;
    let stranger_usdc = env.usdc_account_with(&Pubkey::new_unique(), FUNDS);
    let t22_buyer_usdc = env.fake_token_account(spl_token_2022::ID, USDC_KEY, buyer, FUNDS);
    let buyer_tokens = s.buyer_tokens;

    use midpoint::accounts::CreateBid as A;
    let cases: Vec<Case<A>> = vec![
        case(
            "config seeds",
            move |a: &mut A| a.config = config_copy,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "bid seeds",
            move |a: &mut A| a.bid = other_bid,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "usdc_mint address",
            move |a: &mut A| a.usdc_mint = fake_usdc,
            Want::Midpoint(MidpointError::InvalidUsdcMint),
        ),
        case(
            "vault seeds",
            move |a: &mut A| a.vault = other_vault,
            Want::Anchor(ConstraintSeeds),
        ),
        case(
            "buyer_usdc token::mint",
            move |a: &mut A| a.buyer_usdc = buyer_tokens,
            Want::Anchor(ConstraintTokenMint),
        ),
        case(
            "buyer_usdc token::authority",
            move |a: &mut A| a.buyer_usdc = stranger_usdc,
            Want::Anchor(ConstraintTokenOwner),
        ),
        case(
            "buyer_usdc token::token_program",
            move |a: &mut A| a.buyer_usdc = t22_buyer_usdc,
            Want::Anchor(ConstraintTokenTokenProgram),
        ),
        case(
            "usdc_token_program",
            |a: &mut A| a.usdc_token_program = spl_token_2022::ID,
            Want::Anchor(InvalidProgramId),
        ),
        case(
            "system_program",
            |a: &mut A| a.system_program = spl_token::ID,
            Want::Anchor(InvalidProgramId),
        ),
    ];
    for (label, edit, want) in cases {
        let ix = env.create_bid_ix_with(&s, &p, edit);
        let signer = s.buyer.insecure_clone();
        expect(label, &env.send(&[ix], &[&signer]), want);
        assert!(!env.exists(&bid_pda(&buyer, p.bid_id)));
        assert_eq!(env.token_balance(&s.buyer_usdc), FUNDS);
    }
}

// ---------------------------------------------------------------------------
// Config instructions
// ---------------------------------------------------------------------------

fn admin_ix(accounts: impl anchor_lang::ToAccountMetas, data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: midpoint::ID,
        accounts: accounts.to_account_metas(None),
        data,
    }
}

#[test]
fn config_instructions_reject_substituted_accounts() {
    use anchor_lang::InstructionData;
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let config_copy = env.clone_to_new_address(&config_pda());

    // set_config: config seeds, has_one admin.
    let ix = admin_ix(
        midpoint::accounts::SetConfig {
            admin: admin.pubkey(),
            config: config_copy,
        },
        midpoint::instruction::SetConfig {
            attester: None,
            paused: Some(true),
            admin: None,
        }
        .data(),
    );
    expect(
        "set_config: config seeds",
        &env.send(&[ix], &[&admin]),
        Want::Anchor(ConstraintSeeds),
    );
    let stranger = env.funded();
    expect(
        "set_config: has_one admin",
        &env.set_config(&stranger, None, Some(true), None),
        Want::Midpoint(MidpointError::Unauthorized),
    );

    // accept_admin: config seeds, signer is the pending admin.
    let next = env.funded();
    assert_ok(&env.set_config(&admin, None, None, Some(next.pubkey())));
    let ix = admin_ix(
        midpoint::accounts::AcceptAdmin {
            new_admin: next.pubkey(),
            config: config_copy,
        },
        midpoint::instruction::AcceptAdmin {}.data(),
    );
    expect(
        "accept_admin: config seeds",
        &env.send(&[ix], &[&next]),
        Want::Anchor(ConstraintSeeds),
    );
    expect(
        "accept_admin: pending admin",
        &env.accept_admin(&stranger),
        Want::Midpoint(MidpointError::Unauthorized),
    );

    // migrate_config: config seeds, admin.
    let ix = admin_ix(
        midpoint::accounts::MigrateConfig {
            admin: admin.pubkey(),
            config: config_copy,
            system_program: anchor_lang::system_program::ID,
        },
        midpoint::instruction::MigrateConfig {}.data(),
    );
    expect(
        "migrate_config: config seeds",
        &env.send(&[ix], &[&admin]),
        Want::Anchor(ConstraintSeeds),
    );
    expect(
        "migrate_config: admin",
        &env.migrate_config(&stranger),
        Want::Midpoint(MidpointError::Unauthorized),
    );

    assert!(!env.config().paused);
    assert_eq!(env.config().admin, admin.pubkey());
}

#[test]
fn initialize_config_rejects_substituted_accounts() {
    use anchor_lang::InstructionData;
    let mut env = Env::uninitialized();
    let admin = env.admin.insecure_clone();
    let attester = env.attester.pubkey();
    let base = midpoint::accounts::InitializeConfig {
        authority: admin.pubkey(),
        config: config_pda(),
        program: midpoint::ID,
        program_data: program_data_address(),
        system_program: anchor_lang::system_program::ID,
    };
    let data = midpoint::instruction::InitializeConfig {
        attester,
        usdc_mint: USDC_KEY,
    }
    .data();
    let fake_program_data = env.clone_to_new_address(&program_data_address());

    let mut wrong_config = base;
    wrong_config.config = Pubkey::new_unique();
    let mut wrong_program = base;
    wrong_program.program = spl_token::ID;
    let mut wrong_program_data = base;
    wrong_program_data.program_data = fake_program_data;
    let mut wrong_system = base;
    wrong_system.system_program = spl_token::ID;
    for (label, accounts, want) in [
        ("config seeds", wrong_config, Want::Anchor(ConstraintSeeds)),
        ("program id", wrong_program, Want::Anchor(InvalidProgramId)),
        (
            "program_data address",
            wrong_program_data,
            Want::Midpoint(MidpointError::Unauthorized),
        ),
        (
            "system_program",
            wrong_system,
            Want::Anchor(InvalidProgramId),
        ),
    ] {
        let ix = admin_ix(accounts, data.clone());
        expect(label, &env.send(&[ix], &[&admin]), want);
        assert!(!env.exists(&config_pda()));
    }
}
