//! Deal lifecycle and admin suites: P19-P22, P25, P27, P29-P33, plus the
//! create_deal limits, cancel, and the config instructions.

mod common;

use anchor_lang::prelude::Pubkey;
use common::*;
use midpoint::constants::{MAX_DEAL_DURATION_SECS, MAX_DISCOUNT_BPS, USDC_MINT};
use midpoint::errors::MidpointError;
use midpoint::state::DealStatus;
use solana_keypair::Keypair;
use solana_signer::Signer;

const AMOUNT: u64 = 1_000_000_000; // 1,000 tokens, 6 decimals
const PAY: u64 = 1_000 * USDC;

fn rejected_mint(spec: MintSpec, expected: MidpointError) {
    let mut env = Env::new();
    let d = env.seller_with(spec, AMOUNT);
    let p = DealParams::new(env.now(), AMOUNT, USDC);
    assert_err(&env.create_deal(&d, &p), expected);
    // Nothing escrowed, no deal written.
    assert_eq!(env.token_balance(&d.seller_tokens), AMOUNT);
    assert!(!env.exists(&deal_pda(&d.seller.pubkey(), p.deal_id)));
}

// ---------------------------------------------------------------------------
// Token rules
// ---------------------------------------------------------------------------

/// Audit S16: wrapped SOL is refused under both token programs, for deals and
/// bids, before anything else. A native-mint vault counts lamports above rent
/// as its balance, so anyone could pre-fund a deal's vault address and make
/// `create_deal` fail with `VaultAmountMismatch` for that (seller, deal_id)
/// forever; here the vault address is pre-funded and the error is still the
/// native-mint refusal.
#[test]
fn s16_native_mints_are_refused() {
    use anchor_spl::token::spl_token;
    use anchor_spl::token_2022::spl_token_2022;
    for program in [spl_token::ID, spl_token_2022::ID] {
        let mut env = Env::new();
        let mint = env.native_mint(program);
        let seller = env.funded();
        let seller_tokens = env.fake_token_account(program, mint.key, seller.pubkey(), AMOUNT);
        let p = DealParams::new(env.now(), AMOUNT, USDC);
        let deal = deal_pda(&seller.pubkey(), p.deal_id);
        env.svm.airdrop(&vault_pda(&deal), SOL).unwrap();
        let d = DealSetup {
            seller,
            mint,
            seller_tokens,
            seller_usdc: Pubkey::default(),
        };
        let res = env.create_deal(&d, &p);
        assert_code(
            &res,
            code(MidpointError::NativeMintUnsupported),
            &format!("deal, {program}"),
        );
        assert!(!env.exists(&deal));
        assert_eq!(env.token_balance(&seller_tokens), AMOUNT);

        let buyer = env.funded();
        let buyer_tokens = env.fake_token_account(program, d.mint.key, buyer.pubkey(), 0);
        let buyer_usdc = env.usdc_account_with(&buyer.pubkey(), 1_000 * USDC);
        let s = BidSetup {
            buyer,
            mint: env.native_mint(program),
            buyer_tokens,
            buyer_usdc,
            revoke: false,
        };
        let bp = BidParams::new(env.now(), AMOUNT, 1_000 * USDC);
        let res = env.create_bid(&s, &bp);
        assert_code(
            &res,
            code(MidpointError::NativeMintUnsupported),
            &format!("bid, {program}"),
        );
        assert_eq!(env.token_balance(&buyer_usdc), 1_000 * USDC);
    }
}

#[test]
fn p19_active_mint_authority() {
    let spec = MintSpec {
        revoke_mint_authority: false,
        ..MintSpec::classic(6)
    };
    rejected_mint(spec, MidpointError::MintAuthorityActive);
}

#[test]
fn p20_active_freeze_authority() {
    let spec = MintSpec {
        freeze_authority: true,
        ..MintSpec::classic(6)
    };
    rejected_mint(spec, MidpointError::FreezeAuthorityActive);
}

#[test]
fn p21_token2022_transfer_fee_extension() {
    let spec = MintSpec {
        transfer_fee_bps: Some(100),
        ..MintSpec::token2022(6)
    };
    let expected = if cfg!(feature = "token2022") {
        MidpointError::UnsupportedTokenExtension
    } else {
        MidpointError::UnsupportedTokenProgram
    };
    rejected_mint(spec, expected);
}

#[cfg(feature = "token2022")]
#[test]
fn token2022_mint_authority_rules_still_apply() {
    let spec = MintSpec {
        metadata: true,
        freeze_authority: true,
        ..MintSpec::token2022(6)
    };
    rejected_mint(spec, MidpointError::FreezeAuthorityActive);
}

#[test]
fn p25_thirteen_decimals() {
    rejected_mint(MintSpec::classic(13), MidpointError::UnsupportedDecimals);
}

#[test]
fn twelve_decimals_is_allowed() {
    let mut env = Env::new();
    let d = env.seller_with(MintSpec::classic(12), AMOUNT);
    let p = DealParams::new(env.now(), AMOUNT, 1);
    assert_ok(&env.create_deal(&d, &p));
}

#[test]
fn selling_usdc_is_rejected() {
    let mut env = Env::new();
    let seller = env.funded();
    let usdc = env.usdc();
    let seller_tokens = env.usdc_account_with(&seller.pubkey(), AMOUNT);
    let seller_usdc = env.usdc_account_with(&seller.pubkey(), 0);
    let d = DealSetup {
        seller,
        mint: usdc,
        seller_tokens,
        seller_usdc,
    };
    let p = DealParams::new(env.now(), AMOUNT, 1);
    assert_err(&env.create_deal(&d, &p), MidpointError::MintIsUsdc);
}

// ---------------------------------------------------------------------------
// create_deal limits
// ---------------------------------------------------------------------------

fn create_with(edit: impl Fn(&mut DealParams, i64)) -> TxResult {
    let mut env = Env::new();
    let d = env.seller_with(MintSpec::classic(6), AMOUNT);
    let now = env.now();
    let mut p = DealParams::new(now, AMOUNT, USDC);
    edit(&mut p, now);
    env.create_deal(&d, &p)
}

#[test]
fn p27_zero_amount_or_zero_minimum() {
    assert_err(
        &create_with(|p, _| p.token_amount = 0),
        MidpointError::InvalidAmount,
    );
    assert_err(
        &create_with(|p, _| p.min_proceeds_usdc = 0),
        MidpointError::InvalidAmount,
    );
}

#[test]
fn discount_limit() {
    assert_ok(&create_with(|p, _| p.discount_bps = MAX_DISCOUNT_BPS));
    assert_err(
        &create_with(|p, _| p.discount_bps = MAX_DISCOUNT_BPS + 1),
        MidpointError::DiscountTooHigh,
    );
}

#[test]
fn expiry_limits() {
    assert_err(
        &create_with(|p, now| p.expires_at = now),
        MidpointError::InvalidExpiry,
    );
    assert_err(
        &create_with(|p, now| p.expires_at = now - 1),
        MidpointError::InvalidExpiry,
    );
    assert_err(
        &create_with(|p, now| p.expires_at = now + MAX_DEAL_DURATION_SECS + 1),
        MidpointError::InvalidExpiry,
    );
    assert_err(
        &create_with(|p, _| p.expires_at = i64::MAX),
        MidpointError::InvalidExpiry,
    );
    assert_ok(&create_with(|p, now| p.expires_at = now + 1));
    assert_ok(&create_with(|p, now| {
        p.expires_at = now + MAX_DEAL_DURATION_SECS
    }));
}

#[test]
fn seller_without_enough_tokens_cannot_create() {
    let res = create_with(|p, _| p.token_amount = AMOUNT + 1);
    assert_code(&res, SPL_INSUFFICIENT_FUNDS, "InsufficientFunds");
}

#[test]
fn named_buyer_cannot_be_the_zero_address() {
    assert_err(
        &create_with(|p, _| p.allowed_buyer = Some(Pubkey::default())),
        MidpointError::ZeroAddress,
    );
}

#[test]
fn vault_address_holding_data_or_owned_elsewhere_is_refused() {
    // Only a plain system account with lamports can be adopted as the vault.
    for (owner, data) in [
        (anchor_lang::system_program::ID, vec![0u8; 1]),
        (Pubkey::new_unique(), vec![]),
    ] {
        let mut env = Env::new();
        let d = env.seller_with(MintSpec::classic(6), AMOUNT);
        let p = DealParams::new(env.now(), AMOUNT, USDC);
        let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
        env.write_account(vault_pda(&deal), owner, data);
        assert_err(&env.create_deal(&d, &p), MidpointError::VaultAccountInvalid);
        assert_eq!(env.token_balance(&d.seller_tokens), AMOUNT);
    }
}

#[test]
fn deal_id_cannot_be_reused() {
    let mut env = Env::new();
    let d = env.seller_with(MintSpec::classic(6), 2 * AMOUNT);
    let p = DealParams::new(env.now(), AMOUNT, USDC);
    assert_ok(&env.create_deal(&d, &p));
    assert_code(
        &env.create_deal(&d, &p),
        SYSTEM_ACCOUNT_IN_USE,
        "AccountAlreadyInUse",
    );
    // Even after cancelling: deals are never closed.
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    assert_ok(&env.cancel(&d, &deal));
    assert_code(
        &env.create_deal(&d, &p),
        SYSTEM_ACCOUNT_IN_USE,
        "AccountAlreadyInUse",
    );
}

#[test]
fn created_deal_records_every_field() {
    let mut env = Env::new();
    let d = env.seller_with(MintSpec::classic(6), AMOUNT);
    let buyer = Pubkey::new_unique();
    let mut p = DealParams::new(env.now(), AMOUNT, 950 * USDC);
    p.deal_id = 42;
    p.discount_bps = 125;
    p.allowed_buyer = Some(buyer);
    assert_ok(&env.create_deal(&d, &p));
    let key = deal_pda(&d.seller.pubkey(), 42);
    let deal = env.deal(&key);
    assert_eq!(deal.version, midpoint::constants::DEAL_VERSION);
    assert_eq!(deal.seller, d.seller.pubkey());
    assert_eq!(deal.deal_id, 42);
    assert_eq!(deal.allowed_buyer, Some(buyer));
    assert_eq!(deal.token_mint, d.mint.key);
    assert_eq!(deal.token_program, d.mint.program);
    assert_eq!(deal.token_decimals, 6);
    assert_eq!(deal.token_amount, AMOUNT);
    assert_eq!(deal.min_proceeds_usdc, 950 * USDC);
    assert_eq!(deal.discount_bps, 125);
    assert_eq!(deal.created_at, env.now());
    assert_eq!(deal.expires_at, p.expires_at);
    assert_eq!(deal.status, DealStatus::Open);
    assert_eq!(deal.buyer, Pubkey::default());
    assert_eq!(deal.payment_usdc, 0);
    assert_eq!(deal.attestation_digest, [0; 32]);
    // The vault is a token account owned by the deal PDA.
    let vault = env.svm.get_account(&vault_pda(&key)).unwrap();
    assert_eq!(vault.owner, d.mint.program);
    assert_eq!(env.token_balance(&vault_pda(&key)), AMOUNT);
    assert_eq!(env.token_balance(&d.seller_tokens), 0);
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

struct Open {
    env: Env,
    d: DealSetup,
    deal: Pubkey,
}

fn open_with(edit: impl Fn(&mut DealParams)) -> Open {
    let mut env = Env::new();
    let d = env.seller_with(MintSpec::classic(6), AMOUNT);
    let mut p = DealParams::new(env.now(), AMOUNT, 900 * USDC);
    edit(&mut p);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    Open { env, d, deal }
}

#[test]
fn cancel_returns_tokens_and_closes_vault() {
    let mut o = open_with(|_| {});
    let lamports = o.env.lamports(&o.d.seller.pubkey());
    let rent = o.env.lamports(&vault_pda(&o.deal));
    assert_ok(&o.env.cancel(&o.d, &o.deal));
    assert_eq!(o.env.token_balance(&o.d.seller_tokens), AMOUNT);
    assert!(!o.env.exists(&vault_pda(&o.deal)));
    assert_eq!(o.env.deal(&o.deal).status, DealStatus::Cancelled);
    // The vault's rent comes back, less the 5,000-lamport transaction fee.
    assert_eq!(
        o.env.lamports(&o.d.seller.pubkey()),
        lamports + rent - 5_000
    );
}

#[test]
fn p29_cancel_by_someone_other_than_the_seller() {
    let mut o = open_with(|_| {});
    let intruder = o.env.funded();
    let ix = o.env.cancel_ix(&o.d, &o.deal, &intruder.pubkey());
    assert_anchor_err(
        &o.env.send(&[ix], &[&intruder]),
        AnchorErrorCode::ConstraintHasOne,
    );
    assert_eq!(o.env.token_balance(&vault_pda(&o.deal)), AMOUNT);
}

#[test]
fn p30_take_after_cancel() {
    let mut o = open_with(|_| {});
    assert_ok(&o.env.cancel(&o.d, &o.deal));
    let b = o.env.buyer_for(&o.d, 10_000 * USDC);
    let args = o.env.args(ONE_USD_E18);
    assert_err(
        &o.env.take(&o.d, &o.deal, &b, PAY, &args),
        MidpointError::DealNotOpen,
    );
    // And cancelling twice.
    assert_err(&o.env.cancel(&o.d, &o.deal), MidpointError::DealNotOpen);
}

#[test]
fn cancel_after_settlement_is_deal_not_open() {
    let mut o = open_with(|_| {});
    let b = o.env.buyer_for(&o.d, 10_000 * USDC);
    let args = o.env.args(ONE_USD_E18);
    assert_ok(&o.env.take(&o.d, &o.deal, &b, PAY, &args));
    assert_err(&o.env.cancel(&o.d, &o.deal), MidpointError::DealNotOpen);
}

#[test]
fn p31_take_after_deal_expiry() {
    let mut o = open_with(|_| {});
    let expires_at = o.env.deal(&o.deal).expires_at;
    let b = o.env.buyer_for(&o.d, 10_000 * USDC);

    o.env.set_clock(expires_at);
    let args = o.env.args(ONE_USD_E18);
    assert_err(
        &o.env.take(&o.d, &o.deal, &b, PAY, &args),
        MidpointError::DealExpired,
    );
    // One second earlier still works.
    o.env.set_clock(expires_at - 1);
    let args = o.env.args(ONE_USD_E18);
    assert_ok(&o.env.take(&o.d, &o.deal, &b, PAY, &args));
}

#[test]
fn cancel_after_expiry_is_allowed() {
    let mut o = open_with(|_| {});
    o.env.advance(MAX_DEAL_DURATION_SECS * 2);
    assert_ok(&o.env.cancel(&o.d, &o.deal));
    assert_eq!(o.env.token_balance(&o.d.seller_tokens), AMOUNT);
}

#[test]
fn p32_named_buyer_different_signer() {
    let named = Keypair::new();
    let named_key = named.pubkey();
    let mut o = open_with(|p| p.allowed_buyer = Some(named_key));
    let other = o.env.buyer_for(&o.d, 10_000 * USDC);
    let args = o.env.args(ONE_USD_E18);
    assert_err(
        &o.env.take(&o.d, &o.deal, &other, PAY, &args),
        MidpointError::BuyerNotAllowed,
    );

    // The named buyer can take it.
    o.env.svm.airdrop(&named_key, 10 * SOL).unwrap();
    let tokens = o.env.create_token_account(&o.d.mint, &named_key);
    let usdc = o.env.usdc_account_with(&named_key, 10_000 * USDC);
    let b = BuyerSetup {
        buyer: named,
        tokens,
        usdc,
    };
    assert_ok(&o.env.take(&o.d, &o.deal, &b, PAY, &args));
}

#[test]
fn p33_program_paused() {
    let mut o = open_with(|_| {});
    o.env.pause(true);

    // take is blocked.
    let b = o.env.buyer_for(&o.d, 10_000 * USDC);
    let args = o.env.args(ONE_USD_E18);
    assert_err(
        &o.env.take(&o.d, &o.deal, &b, PAY, &args),
        MidpointError::Paused,
    );

    // create_deal is blocked.
    let d2 = o.env.seller_with(MintSpec::classic(6), AMOUNT);
    let p2 = DealParams::new(o.env.now(), AMOUNT, USDC);
    assert_err(&o.env.create_deal(&d2, &p2), MidpointError::Paused);

    // Unpausing restores take.
    o.env.pause(false);
    assert_ok(&o.env.take(&o.d, &o.deal, &b, PAY, &args));
}

#[test]
fn p33_cancel_works_while_paused() {
    let mut o = open_with(|_| {});
    o.env.pause(true);
    assert_ok(&o.env.cancel(&o.d, &o.deal));
    assert_eq!(o.env.token_balance(&o.d.seller_tokens), AMOUNT);
}

// ---------------------------------------------------------------------------
// USDC mint (P22)
// ---------------------------------------------------------------------------

#[test]
fn p22_wrong_usdc_mint_in_initialize_config() {
    let mut env = Env::uninitialized();
    let attester = env.attester.pubkey();
    assert_err(
        &env.initialize_config(attester, Pubkey::new_unique()),
        MidpointError::InvalidUsdcMint,
    );
    assert!(!env.exists(&config_pda()));
}

#[test]
fn p22_wrong_usdc_mint_in_take() {
    let mut o = open_with(|_| {});
    // A look-alike 6-decimal mint with accounts for buyer and seller.
    let fake = o.env.create_mint(MintSpec::classic(6));
    let buyer = o.env.funded();
    let buyer_tokens = o.env.create_token_account(&o.d.mint, &buyer.pubkey());
    let buyer_fake = o
        .env
        .token_account_with(&fake, &buyer.pubkey(), 10_000 * USDC);
    let seller_fake = o.env.create_token_account(&fake, &o.d.seller.pubkey());
    let b = BuyerSetup {
        buyer,
        tokens: buyer_tokens,
        usdc: buyer_fake,
    };

    let args = o.env.args(ONE_USD_E18);
    let msg = o.env.message_for(&o.deal, &args);
    let verify = ed25519_ix(&o.env.attester, &msg);
    let mut take = o.env.take_ix(&o.d, &o.deal, &b, PAY, &args);
    // Accounts 7, 8, 9: usdc_mint, buyer_usdc, seller_usdc.
    assert_eq!(take.accounts[7].pubkey, USDC_MINT);
    take.accounts[7].pubkey = fake.key;
    take.accounts[9].pubkey = seller_fake;
    let signer = b.buyer.insecure_clone();
    assert_err(
        &o.env.send(&[verify, take], &[&signer]),
        MidpointError::InvalidUsdcMint,
    );
    assert_eq!(o.env.token_balance(&vault_pda(&o.deal)), AMOUNT);
}

#[test]
fn take_pays_the_deal_seller_only() {
    // A buyer cannot redirect payment to their own "seller" USDC account.
    let mut o = open_with(|_| {});
    let b = o.env.buyer_for(&o.d, 10_000 * USDC);
    let decoy = o.env.usdc_account_with(&b.buyer.pubkey(), 0);
    let args = o.env.args(ONE_USD_E18);
    let verify = ed25519_ix(&o.env.attester, &o.env.message_for(&o.deal, &args));
    let mut take = o.env.take_ix(&o.d, &o.deal, &b, PAY, &args);
    take.accounts[9].pubkey = decoy;
    let signer = b.buyer.insecure_clone();
    let res = o.env.send(&[verify, take], &[&signer]);
    assert_anchor_err(&res, AnchorErrorCode::ConstraintTokenOwner);
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

#[test]
fn initialize_config_records_admin_and_attester() {
    let env = Env::new();
    let config = env.config();
    assert_eq!(config.admin, env.admin.pubkey());
    assert_eq!(config.attester, env.attester.pubkey());
    assert_eq!(config.usdc_mint, USDC_MINT);
    assert!(!config.paused);
}

#[test]
fn only_the_upgrade_authority_can_initialize() {
    let mut env = Env::uninitialized();
    let stranger = env.funded();
    let attester = env.attester.pubkey();
    assert_err(
        &env.initialize_config_as(&stranger, attester, USDC_MINT),
        MidpointError::Unauthorized,
    );
    assert!(!env.exists(&config_pda()));
}

#[test]
fn immutable_program_cannot_be_initialized() {
    let mut env = Env::uninitialized();
    env.set_upgrade_authority(None);
    let attester = env.attester.pubkey();
    assert_err(
        &env.initialize_config(attester, USDC_MINT),
        MidpointError::Unauthorized,
    );
}

#[test]
fn initialize_config_rejects_zero_attester() {
    let mut env = Env::uninitialized();
    assert_err(
        &env.initialize_config(Pubkey::default(), USDC_MINT),
        MidpointError::ZeroAddress,
    );
}

#[test]
fn initialize_config_runs_once() {
    let mut env = Env::new();
    let attester = env.attester.pubkey();
    assert_code(
        &env.initialize_config(attester, USDC_MINT),
        SYSTEM_ACCOUNT_IN_USE,
        "AccountAlreadyInUse",
    );
}

#[test]
fn set_config_requires_the_admin() {
    let mut env = Env::new();
    let stranger = env.funded();
    assert_err(
        &env.set_config(&stranger, None, Some(true), None),
        MidpointError::Unauthorized,
    );
    assert!(!env.config().paused);
}

#[test]
fn set_config_rejects_zero_addresses() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    assert_err(
        &env.set_config(&admin, Some(Pubkey::default()), None, None),
        MidpointError::ZeroAddress,
    );
    assert_err(
        &env.set_config(&admin, None, None, Some(Pubkey::default())),
        MidpointError::ZeroAddress,
    );
}
