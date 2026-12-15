//! Bid suites: the reverse direction. A buyer escrows USDC with
//! `create_bid`; a seller fills it at an attested price with `fill_bid`; the
//! buyer can always take the USDC back with `cancel_bid`.

mod common;

use anchor_lang::prelude::Pubkey;
use common::*;
use midpoint::attestation::message_digest;
use midpoint::constants::USDC_MINT;
use midpoint::errors::MidpointError;
use midpoint::math::payment_usdc;
use midpoint::state::DealStatus;
use solana_signer::Signer;

/// 1,000 tokens (6 decimals) wanted, 1,200 USDC escrowed, one seller holding
/// exactly 1,000 tokens.
fn open_bid(env: &mut Env) -> (BidSetup, Pubkey, FillerSetup) {
    let amount = 1_000 * 10u64.pow(6);
    let s = env.bidder_with(MintSpec::classic(6), 5_000 * USDC);
    let f = env.filler_for(&s, amount);
    env.seal(&s);
    let p = BidParams::new(env.now(), amount, 1_200 * USDC);
    assert_ok(&env.create_bid(&s, &p));
    let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);
    (s, bid, f)
}

#[test]
fn b1_create_bid_escrows_the_maximum() {
    let mut env = Env::new();
    let (s, bid, _f) = open_bid(&mut env);

    assert_eq!(env.token_balance(&bid_vault_pda(&bid)), 1_200 * USDC);
    assert_eq!(env.token_balance(&s.buyer_usdc), 3_800 * USDC);

    let record = env.bid(&bid);
    assert_eq!(record.version, 1);
    assert_eq!(record.buyer, s.buyer.pubkey());
    assert_eq!(record.token_mint, s.mint.key);
    assert_eq!(record.token_program, s.mint.program);
    assert_eq!(record.token_decimals, 6);
    assert_eq!(record.token_amount, 1_000 * 10u64.pow(6));
    assert_eq!(record.max_payment_usdc, 1_200 * USDC);
    assert_eq!(record.created_at, env.now());
    assert_eq!(record.status, DealStatus::Open);
    assert_eq!(record.seller, Pubkey::default());
}

#[test]
fn b2_fill_pays_the_seller_and_refunds_the_rest() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let buyer_lamports = env.lamports(&s.buyer.pubkey());
    let vault_rent = env.lamports(&bid_vault_pda(&bid));

    // A second bid with 5% off, filled at $1.10: 1,000 x 1.10 x 0.95 = 1,045 USDC.
    let amount = 1_000 * 10u64.pow(6);
    let s2 = env.bidder_with(MintSpec::classic(6), 2_000 * USDC);
    let f2 = env.filler_for(&s2, amount);
    env.seal(&s2);
    let mut bp = BidParams::new(env.now(), amount, 1_200 * USDC);
    bp.discount_bps = 500;
    assert_ok(&env.create_bid(&s2, &bp));
    let bid2 = bid_pda(&s2.buyer.pubkey(), bp.bid_id);

    let price = ONE_USD_E18 * 11 / 10;
    let args = env.args(price);
    let expected = payment_usdc(amount, 6, price, 6, 500).unwrap();
    assert_eq!(expected, 1_045 * USDC);
    assert_ok(&env.fill_bid(&s2, &bid2, &f2, 1_000 * USDC, &args));

    assert_eq!(env.token_balance(&f2.usdc), expected);
    assert_eq!(env.token_balance(&f2.tokens), 0);
    assert_eq!(env.token_balance(&s2.buyer_tokens), amount);
    // 2,000 - 1,200 escrowed + 155 refunded.
    assert_eq!(env.token_balance(&s2.buyer_usdc), 955 * USDC);
    assert!(!env.exists(&bid_vault_pda(&bid2)), "vault must be closed");

    let record = env.bid(&bid2);
    assert_eq!(record.status, DealStatus::Settled);
    assert_eq!(record.seller, f2.seller.pubkey());
    assert_eq!(record.payment_usdc, expected);
    assert_eq!(record.price_usd_e18, price);
    assert_eq!(
        record.attestation_digest,
        message_digest(&env.bid_message_for(&bid2, &args))
    );
    assert_eq!(record.settled_at, env.now());

    // The first bid, filled at exactly $1: 1,000 USDC, vault rent to the buyer.
    let args = env.args(ONE_USD_E18);
    assert_ok(&env.fill_bid(&s, &bid, &f, 1_000 * USDC, &args));
    assert_eq!(env.token_balance(&f.usdc), 1_000 * USDC);
    assert_eq!(env.token_balance(&s.buyer_usdc), 4_000 * USDC);
    assert_eq!(
        env.lamports(&s.buyer.pubkey()),
        buyer_lamports + vault_rent,
        "the vault's rent goes back to the buyer"
    );
}

#[test]
fn b3_fill_at_exactly_the_maximum() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let args = env.args(ONE_USD_E18 * 12 / 10);
    assert_ok(&env.fill_bid(&s, &bid, &f, 0, &args));
    assert_eq!(env.token_balance(&f.usdc), 1_200 * USDC);
    assert_eq!(env.token_balance(&s.buyer_usdc), 3_800 * USDC);
}

#[test]
fn b4_payment_above_the_bid_maximum() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    // $1.21 a token: 1,210 USDC > 1,200 escrowed.
    let args = env.args(ONE_USD_E18 * 121 / 100);
    assert_err(
        &env.fill_bid(&s, &bid, &f, 0, &args),
        MidpointError::MaxPaymentExceeded,
    );
}

#[test]
fn b5_payment_below_the_seller_minimum() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let args = env.args(ONE_USD_E18);
    assert_err(
        &env.fill_bid(&s, &bid, &f, 1_000 * USDC + 1, &args),
        MidpointError::MinProceedsNotMet,
    );
}

#[test]
fn b6_zero_payment_is_rejected() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let args = env.args(1);
    assert_err(
        &env.fill_bid(&s, &bid, &f, 0, &args),
        MidpointError::ZeroPayment,
    );
}

#[test]
fn b7_named_seller_only() {
    let mut env = Env::new();
    let amount = 100 * 10u64.pow(6);
    let s = env.bidder_with(MintSpec::classic(6), 500 * USDC);
    let named = env.filler_for(&s, amount);
    let other = env.filler_for(&s, amount);
    env.seal(&s);
    let mut p = BidParams::new(env.now(), amount, 200 * USDC);
    p.allowed_seller = Some(named.seller.pubkey());
    assert_ok(&env.create_bid(&s, &p));
    let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);

    let args = env.args(ONE_USD_E18);
    assert_err(
        &env.fill_bid(&s, &bid, &other, 0, &args),
        MidpointError::SellerNotAllowed,
    );
    let args = env.args(ONE_USD_E18);
    assert_ok(&env.fill_bid(&s, &bid, &named, 0, &args));
}

#[test]
fn b8_filling_twice_or_cancelling_after_is_bid_not_open() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let args = env.args(ONE_USD_E18);
    assert_ok(&env.fill_bid(&s, &bid, &f, 0, &args));

    let f2 = FillerSetup {
        seller: f.seller.insecure_clone(),
        tokens: f.tokens,
        usdc: f.usdc,
    };
    let args = env.args(ONE_USD_E18);
    assert_err(
        &env.fill_bid(&s, &bid, &f2, 0, &args),
        MidpointError::BidNotOpen,
    );
    assert_err(&env.cancel_bid(&s, &bid), MidpointError::BidNotOpen);
}

#[test]
fn b9_expired_bid_cannot_be_filled_but_can_be_cancelled() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    env.advance(86_400);
    let args = env.args(ONE_USD_E18);
    assert_err(
        &env.fill_bid(&s, &bid, &f, 0, &args),
        MidpointError::BidExpired,
    );
    assert_ok(&env.cancel_bid(&s, &bid));
    assert_eq!(env.token_balance(&s.buyer_usdc), 5_000 * USDC);
}

#[test]
fn b10_paused_blocks_create_and_fill_but_not_cancel() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    env.pause(true);

    let args = env.args(ONE_USD_E18);
    assert_err(&env.fill_bid(&s, &bid, &f, 0, &args), MidpointError::Paused);
    let mut p = BidParams::new(env.now(), 10, USDC);
    p.bid_id = 2;
    assert_err(&env.create_bid(&s, &p), MidpointError::Paused);

    assert_ok(&env.cancel_bid(&s, &bid));
    assert_eq!(env.token_balance(&s.buyer_usdc), 5_000 * USDC);
    assert!(!env.exists(&bid_vault_pda(&bid)));
    assert_eq!(env.bid(&bid).status, DealStatus::Cancelled);
}

#[test]
fn b11_only_the_buyer_can_cancel() {
    let mut env = Env::new();
    let (s, bid, _f) = open_bid(&mut env);
    let stranger = env.funded();
    let ix = env.cancel_bid_ix(&s, &bid, &stranger.pubkey());
    let res = env.send(&[ix], &[&stranger]);
    assert_anchor_err(&res, AnchorErrorCode::ConstraintHasOne);
    assert_eq!(env.bid(&bid).status, DealStatus::Open);
}

#[test]
fn b12_create_bid_rules() {
    let mut env = Env::new();
    let s = env.bidder_with(MintSpec::classic(6), 500 * USDC);
    env.seal(&s);
    let now = env.now();

    let zero_amount = BidParams::new(now, 0, USDC);
    assert_err(
        &env.create_bid(&s, &zero_amount),
        MidpointError::InvalidAmount,
    );
    let zero_usdc = BidParams::new(now, 10, 0);
    assert_err(
        &env.create_bid(&s, &zero_usdc),
        MidpointError::InvalidAmount,
    );

    let mut discount = BidParams::new(now, 10, USDC);
    discount.discount_bps = 5_001;
    assert_err(
        &env.create_bid(&s, &discount),
        MidpointError::DiscountTooHigh,
    );

    let mut past = BidParams::new(now, 10, USDC);
    past.expires_at = now;
    assert_err(&env.create_bid(&s, &past), MidpointError::InvalidExpiry);
    let mut too_far = BidParams::new(now, 10, USDC);
    too_far.expires_at = now + 7 * 86_400 + 1;
    assert_err(&env.create_bid(&s, &too_far), MidpointError::InvalidExpiry);

    // More USDC than the buyer holds: the SPL transfer fails, nothing is left.
    let greedy = BidParams::new(now, 10, 500 * USDC + 1);
    assert_code(
        &env.create_bid(&s, &greedy),
        SPL_INSUFFICIENT_FUNDS,
        "InsufficientFunds",
    );
    assert!(!env.exists(&bid_pda(&s.buyer.pubkey(), 1)));
}

#[test]
fn b13_token_rules_apply_to_bids() {
    let mut env = Env::new();
    // A mint whose authority is still live.
    let mut spec = MintSpec::classic(6);
    spec.revoke_mint_authority = false;
    let s = env.bidder_with(spec, 500 * USDC);
    env.seal(&s);
    let p = BidParams::new(env.now(), 10, USDC);
    assert_err(&env.create_bid(&s, &p), MidpointError::MintAuthorityActive);

    // USDC itself.
    let usdc_bid = BidSetup {
        buyer: s.buyer.insecure_clone(),
        mint: env.usdc(),
        buyer_tokens: s.buyer_usdc,
        buyer_usdc: s.buyer_usdc,
        revoke: false,
    };
    assert_eq!(usdc_bid.mint.key, USDC_MINT);
    assert_err(&env.create_bid(&usdc_bid, &p), MidpointError::MintIsUsdc);
}

#[test]
fn b14_a_deal_attestation_cannot_fill_a_bid() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    // A deal on the same mint, created in the same second.
    let d = DealSetup {
        seller: f.seller.insecure_clone(),
        mint: TestMint {
            key: s.mint.key,
            program: s.mint.program,
            decimals: 6,
            authority: s.mint.authority.insecure_clone(),
        },
        seller_tokens: f.tokens,
        seller_usdc: f.usdc,
    };
    let dp = DealParams::new(env.now(), 10, 1);
    assert_ok(&env.create_deal(&d, &dp));
    let deal = deal_pda(&f.seller.pubkey(), dp.deal_id);
    assert_eq!(env.deal(&deal).created_at, env.bid(&bid).created_at);

    let args = env.args(ONE_USD_E18);
    let deal_msg = env.message_for(&deal, &args);
    let verify = ed25519_ix(&env.attester, &deal_msg);
    let fill = env.fill_bid_ix(&s, &bid, &f, 0, &args);
    let seller = f.seller.insecure_clone();
    assert_err(
        &env.send(&[verify, fill], &[&seller]),
        MidpointError::MessageMismatch,
    );
}

#[test]
fn b15_wrong_signer_and_stale_attestation() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let args = env.args(ONE_USD_E18);
    let msg = env.bid_message_for(&bid, &args);
    let impostor = solana_keypair::Keypair::new();
    let verify = ed25519_ix(&impostor, &msg);
    let fill = env.fill_bid_ix(&s, &bid, &f, 0, &args);
    let seller = f.seller.insecure_clone();
    assert_err(
        &env.send(&[verify, fill], &[&seller]),
        MidpointError::AttesterMismatch,
    );

    let mut args = env.args(ONE_USD_E18);
    args.expires_at = args.issued_at + 30;
    env.advance(31);
    assert_err(
        &env.fill_bid(&s, &bid, &f, 0, &args),
        MidpointError::AttestationExpired,
    );

    // Without the verify instruction at all.
    let args = env.args(ONE_USD_E18);
    let fill = env.fill_bid_ix(&s, &bid, &f, 0, &args);
    assert_err(
        &env.send(&[fill], &[&seller]),
        MidpointError::MissingEd25519Instruction,
    );
    assert_eq!(env.bid(&bid).status, DealStatus::Open);
}

#[test]
fn b16_seller_short_of_tokens_reverts_everything() {
    let mut env = Env::new();
    let amount = 1_000 * 10u64.pow(6);
    let s = env.bidder_with(MintSpec::classic(6), 5_000 * USDC);
    let f = env.filler_for(&s, amount - 1);
    env.seal(&s);
    let p = BidParams::new(env.now(), amount, 1_200 * USDC);
    assert_ok(&env.create_bid(&s, &p));
    let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);

    let args = env.args(ONE_USD_E18);
    assert_code(
        &env.fill_bid(&s, &bid, &f, 0, &args),
        SPL_INSUFFICIENT_FUNDS,
        "InsufficientFunds",
    );
    assert_eq!(env.token_balance(&bid_vault_pda(&bid)), 1_200 * USDC);
    assert_eq!(env.token_balance(&f.usdc), 0);
    assert_eq!(env.bid(&bid).status, DealStatus::Open);
}

#[test]
fn b17_usdc_donated_to_the_vault_goes_back_to_the_buyer() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let usdc = env.usdc();
    env.mint_to(&usdc, &bid_vault_pda(&bid), 7 * USDC);

    let args = env.args(ONE_USD_E18);
    assert_ok(&env.fill_bid(&s, &bid, &f, 0, &args));
    assert_eq!(env.token_balance(&f.usdc), 1_000 * USDC);
    // 3,800 + 200 unused + 7 donated.
    assert_eq!(env.token_balance(&s.buyer_usdc), 4_007 * USDC);
    assert!(!env.exists(&bid_vault_pda(&bid)));
}

#[test]
fn b18_prefunded_vault_address_does_not_block_create_bid() {
    let mut env = Env::new();
    let amount = 100 * 10u64.pow(6);
    let s = env.bidder_with(MintSpec::classic(6), 500 * USDC);
    let f = env.filler_for(&s, amount);
    env.seal(&s);
    let p = BidParams::new(env.now(), amount, 150 * USDC);
    let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);

    let griefer = env.funded();
    let ix = anchor_lang::solana_program::system_instruction::transfer(
        &griefer.pubkey(),
        &bid_vault_pda(&bid),
        1_000_000,
    );
    assert_ok(&env.send(&[ix], &[&griefer]));

    assert_ok(&env.create_bid(&s, &p));
    assert_eq!(env.token_balance(&bid_vault_pda(&bid)), 150 * USDC);
    let args = env.args(ONE_USD_E18);
    assert_ok(&env.fill_bid(&s, &bid, &f, 0, &args));
}

#[test]
fn b19_fill_bid_fits_the_default_compute_budget() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let args = env.args(ONE_USD_E18);
    let meta = env.fill_bid(&s, &bid, &f, 0, &args).expect("fills");
    assert!(
        meta.compute_units_consumed < 100_000,
        "fill_bid used {} compute units",
        meta.compute_units_consumed
    );
    println!("fill_bid compute units: {}", meta.compute_units_consumed);
}

#[test]
fn b20_named_seller_cannot_be_the_zero_address() {
    let mut env = Env::new();
    let s = env.bidder_with(MintSpec::classic(6), 500 * USDC);
    env.seal(&s);
    let mut p = BidParams::new(env.now(), 10, USDC);
    p.allowed_seller = Some(Pubkey::default());
    assert_err(&env.create_bid(&s, &p), MidpointError::ZeroAddress);
    assert!(!env.exists(&bid_pda(&s.buyer.pubkey(), p.bid_id)));
}

// ---------------------------------------------------------------------------
// fill_bid's verify-instruction rules: the P15-P18 cases from take.
// ---------------------------------------------------------------------------

/// Sends `verify` (any instructions) then `fill_bid` for an open bid.
fn fill_after(
    env: &mut Env,
    s: &BidSetup,
    bid: &Pubkey,
    f: &FillerSetup,
    args: &midpoint::AttestationArgs,
    before: Vec<anchor_lang::solana_program::instruction::Instruction>,
) -> TxResult {
    let mut ixs = before;
    ixs.push(env.fill_bid_ix(s, bid, f, 0, args));
    let seller = f.seller.insecure_clone();
    env.send(&ixs, &[&seller])
}

#[track_caller]
fn assert_bid_untouched(env: &Env, bid: &Pubkey, f: &FillerSetup) {
    assert_eq!(env.token_balance(&bid_vault_pda(bid)), 1_200 * USDC);
    assert_eq!(env.token_balance(&f.usdc), 0);
    assert_eq!(env.bid(bid).status, DealStatus::Open);
}

#[test]
fn b21_p15_fill_offsets_name_an_explicit_instruction_index() {
    for field in 0..3 {
        let mut env = Env::new();
        let (s, bid, f) = open_bid(&mut env);
        let args = env.args(ONE_USD_E18);
        let mut parts = VerifyParts::signed(&env.attester, &env.bid_message_for(&bid, &args));
        match field {
            0 => parts.sig_ix = 0,
            1 => parts.pk_ix = 0,
            _ => parts.msg_ix = 0,
        }
        assert_err(
            &fill_after(&mut env, &s, &bid, &f, &args, vec![parts.ix()]),
            MidpointError::InvalidEd25519Instruction,
        );
        assert_bid_untouched(&env, &bid, &f);
    }

    // Offsets that point into another, valid verify instruction.
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let args = env.args(ONE_USD_E18);
    let msg = env.bid_message_for(&bid, &args);
    let real = VerifyParts::signed(&env.attester, &msg);
    let mut pointer = VerifyParts::signed(&solana_keypair::Keypair::new(), &msg);
    pointer.sig_ix = 0;
    pointer.pk_ix = 0;
    pointer.msg_ix = 0;
    assert_err(
        &fill_after(&mut env, &s, &bid, &f, &args, vec![real.ix(), pointer.ix()]),
        MidpointError::InvalidEd25519Instruction,
    );
    assert_bid_untouched(&env, &bid, &f);
}

#[test]
fn b22_p16_fill_with_two_signatures_in_the_verify_instruction() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let args = env.args(ONE_USD_E18);
    let msg = env.bid_message_for(&bid, &args);
    let other = solana_keypair::Keypair::new();
    let sig_a: [u8; 64] = env.attester.sign_message(&msg).into();
    let sig_b: [u8; 64] = other.sign_message(&msg).into();
    let header = 2 + 14 * 2;
    let (pk_a, sig_a_off) = (header, header + 32);
    let (pk_b, sig_b_off) = (sig_a_off + 64, sig_a_off + 96);
    let msg_off = sig_b_off + 64;
    let block = |sig: usize, pk: usize| {
        [sig, 0xFFFF, pk, 0xFFFF, msg_off, msg.len(), 0xFFFF]
            .iter()
            .flat_map(|v| (*v as u16).to_le_bytes())
            .collect::<Vec<u8>>()
    };
    let mut data = vec![2u8, 0];
    data.extend(block(sig_a_off, pk_a));
    data.extend(block(sig_b_off, pk_b));
    data.extend_from_slice(env.attester.pubkey().as_ref());
    data.extend_from_slice(&sig_a);
    data.extend_from_slice(other.pubkey().as_ref());
    data.extend_from_slice(&sig_b);
    data.extend_from_slice(&msg);
    assert_err(
        &fill_after(&mut env, &s, &bid, &f, &args, vec![ed25519_raw_ix(data)]),
        MidpointError::InvalidEd25519Instruction,
    );
    assert_bid_untouched(&env, &bid, &f);
}

#[test]
fn b23_p17_fill_verify_instruction_missing_or_not_adjacent() {
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let args = env.args(ONE_USD_E18);
    assert_err(
        &fill_after(&mut env, &s, &bid, &f, &args, vec![]),
        MidpointError::MissingEd25519Instruction,
    );
    let verify = ed25519_ix(&env.attester, &env.bid_message_for(&bid, &args));
    let me = f.seller.pubkey();
    let spacer = anchor_lang::solana_program::system_instruction::transfer(&me, &me, 0);
    assert_err(
        &fill_after(&mut env, &s, &bid, &f, &args, vec![verify, spacer]),
        MidpointError::MissingEd25519Instruction,
    );
    assert_bid_untouched(&env, &bid, &f);
}

#[test]
fn b24_p18_fill_bid_through_cpi_is_rejected() {
    use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
    let mut env = Env::new();
    let (s, bid, f) = open_bid(&mut env);
    let proxy_id = Pubkey::new_unique();
    let so = std::fs::read(cpi_proxy_so_path()).unwrap_or_else(|e| {
        panic!(
            "cannot read {} ({e}); build it: (cd test-programs/cpi-proxy && cargo build-sbf)",
            cpi_proxy_so_path().display()
        )
    });
    env.svm.add_program(proxy_id, &so).unwrap();

    let args = env.args(ONE_USD_E18);
    let verify = ed25519_ix(&env.attester, &env.bid_message_for(&bid, &args));
    let fill = env.fill_bid_ix(&s, &bid, &f, 0, &args);
    let mut accounts = vec![AccountMeta::new_readonly(midpoint::ID, false)];
    accounts.extend(fill.accounts.iter().cloned());
    let via_proxy = Instruction {
        program_id: proxy_id,
        accounts,
        data: fill.data.clone(),
    };
    let seller = f.seller.insecure_clone();
    assert_err(
        &env.send(&[verify, via_proxy], &[&seller]),
        MidpointError::NotTopLevel,
    );
    assert_bid_untouched(&env, &bid, &f);
}

/// Audit B4: a refund never depends on the Config. With the Config in the
/// original 98-byte layout (as after an upgrade, before `migrate_config`) or
/// overwritten with garbage, `cancel_bid` still returns the whole escrow.
#[test]
fn b25_cancel_bid_works_whatever_state_the_config_is_in() {
    let old_layout = |env: &mut Env| {
        let mut account = env.svm.get_account(&config_pda()).unwrap();
        account.data.truncate(midpoint::state::CONFIG_V1_LEN);
        env.svm.set_account(config_pda(), account).unwrap();
    };
    let garbage = |env: &mut Env| {
        let mut account = env.svm.get_account(&config_pda()).unwrap();
        account.data.iter_mut().for_each(|b| *b = 0xa5);
        env.svm.set_account(config_pda(), account).unwrap();
    };
    let cases: [(&str, &dyn Fn(&mut Env)); 2] =
        [("old layout", &old_layout), ("garbage", &garbage)];
    for (label, break_config) in cases {
        let mut env = Env::new();
        let (s, bid, _f) = open_bid(&mut env);
        break_config(&mut env);
        // The broken Config does stop anything that reads it.
        let mut p = BidParams::new(env.now(), 10, USDC);
        p.bid_id = 2;
        assert!(env.create_bid(&s, &p).is_err(), "{label}: create_bid");

        let res = env.cancel_bid(&s, &bid);
        assert!(res.is_ok(), "{label}: {res:?}");
        assert_eq!(env.token_balance(&s.buyer_usdc), 5_000 * USDC, "{label}");
        assert!(!env.exists(&bid_vault_pda(&bid)), "{label}");
        assert_eq!(env.bid(&bid).status, DealStatus::Cancelled, "{label}");
    }
}
