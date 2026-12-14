//! Settlement suites: P1, P2, P3, P10/P28, P23, P24, P26, plus the vault
//! edge cases (tokens donated to the vault, a pre-funded vault address).

mod common;

use common::*;
use midpoint::attestation::message_digest;
use midpoint::errors::MidpointError;
use midpoint::math::payment_usdc;
use midpoint::state::DealStatus;
use solana_signer::Signer;

/// What a settlement should have moved.
struct Expect {
    payment: u64,
    tokens: u64,
    buyer_usdc_before: u64,
}

/// Everything a settled deal must show, checked against before/after balances.
fn assert_settled(
    env: &Env,
    d: &DealSetup,
    deal: &anchor_lang::prelude::Pubkey,
    b: &BuyerSetup,
    args: &midpoint::AttestationArgs,
    e: Expect,
) {
    let Expect {
        payment: expected_payment,
        tokens: expected_tokens,
        buyer_usdc_before,
    } = e;
    assert_eq!(
        env.token_balance(&b.usdc),
        buyer_usdc_before - expected_payment
    );
    assert_eq!(env.token_balance(&d.seller_usdc), expected_payment);
    assert_eq!(env.token_balance(&b.tokens), expected_tokens);
    assert_eq!(env.token_balance(&d.seller_tokens), 0);
    assert!(!env.exists(&vault_pda(deal)), "vault must be closed");

    let record = env.deal(deal);
    assert_eq!(record.status, DealStatus::Settled);
    assert_eq!(record.buyer, b.buyer.pubkey());
    assert_eq!(record.payment_usdc, expected_payment);
    assert_eq!(record.price_usd_e18, args.price_usd_e18);
    assert_eq!(
        record.attestation_digest,
        message_digest(&env.message_for(deal, args))
    );
    assert_eq!(record.settled_at, env.now());
}

#[test]
fn p1_valid_settlement_6_decimal_token() {
    let mut env = Env::new();
    // 40,000 tokens at $1.0000 with a 2.5% discount: 39,000 USDC.
    let amount = 40_000 * 10u64.pow(6);
    let d = env.seller_with(MintSpec::classic(6), amount);
    let mut p = DealParams::new(env.now(), amount, 38_000 * USDC);
    p.discount_bps = 250;
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    assert_eq!(env.token_balance(&vault_pda(&deal)), amount);

    let funds = 50_000 * USDC;
    let b = env.buyer_for(&d, funds);
    let args = env.args(ONE_USD_E18);
    let expected = 39_000 * USDC;
    assert_eq!(
        payment_usdc(amount, 6, args.price_usd_e18, 6, 250).unwrap(),
        expected
    );

    let seller_lamports = env.lamports(&d.seller.pubkey());
    let vault_rent = env.lamports(&vault_pda(&deal));
    assert_ok(&env.take(&d, &deal, &b, expected, &args));
    assert_settled(
        &env,
        &d,
        &deal,
        &b,
        &args,
        Expect {
            payment: expected,
            tokens: amount,
            buyer_usdc_before: funds,
        },
    );
    // The vault's rent goes back to the seller.
    assert_eq!(
        env.lamports(&d.seller.pubkey()),
        seller_lamports + vault_rent
    );
}

#[test]
fn p2_valid_settlement_9_decimal_token() {
    let mut env = Env::new();
    // 1,234,567.891234567 tokens at $0.0042069, no discount.
    let amount = 1_234_567_891_234_567u64;
    let d = env.seller_with(MintSpec::classic(9), amount);
    let p = DealParams::new(env.now(), amount, 5_000 * USDC);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);

    let price = 4_206_900_000_000_000u128; // 0.0042069 * 10^18
                                           // floor(1234567.891234567 * 0.0042069 * 10^6) = 5_193_703_661
    let expected = 5_193_703_661u64;
    assert_eq!(payment_usdc(amount, 9, price, 6, 0).unwrap(), expected);

    let funds = 10_000 * USDC;
    let b = env.buyer_for(&d, funds);
    let args = env.args(price);
    assert_ok(&env.take(&d, &deal, &b, expected, &args));
    assert_settled(
        &env,
        &d,
        &deal,
        &b,
        &args,
        Expect {
            payment: expected,
            tokens: amount,
            buyer_usdc_before: funds,
        },
    );
}

#[cfg(feature = "token2022")]
#[test]
fn p3_valid_settlement_token2022_metadata_only() {
    let mut env = Env::new();
    let amount = 500 * 10u64.pow(9);
    let spec = MintSpec {
        metadata: true,
        ..MintSpec::token2022(9)
    };
    let d = env.seller_with(spec, amount);
    let p = DealParams::new(env.now(), amount, 400 * USDC);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    assert_eq!(
        env.deal(&deal).token_program,
        anchor_spl::token_2022::spl_token_2022::ID
    );

    let funds = 1_000 * USDC;
    let b = env.buyer_for(&d, funds);
    let args = env.args(ONE_USD_E18);
    let expected = 500 * USDC;
    assert_ok(&env.take(&d, &deal, &b, expected, &args));
    assert_settled(
        &env,
        &d,
        &deal,
        &b,
        &args,
        Expect {
            payment: expected,
            tokens: amount,
            buyer_usdc_before: funds,
        },
    );
}

#[cfg(not(feature = "token2022"))]
#[test]
fn p3_without_feature_token2022_mint_is_rejected() {
    let mut env = Env::new();
    let spec = MintSpec {
        metadata: true,
        ..MintSpec::token2022(9)
    };
    let d = env.seller_with(spec, 1_000);
    let p = DealParams::new(env.now(), 1_000, USDC);
    assert_err(
        &env.create_deal(&d, &p),
        MidpointError::UnsupportedTokenProgram,
    );
}

/// One open deal at $1 for 1,000 six-decimal tokens, and a funded buyer.
fn open_deal(env: &mut Env) -> (DealSetup, anchor_lang::prelude::Pubkey, BuyerSetup) {
    let amount = 1_000 * 10u64.pow(6);
    let d = env.seller_with(MintSpec::classic(6), amount);
    let p = DealParams::new(env.now(), amount, 900 * USDC);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    let b = env.buyer_for(&d, 10_000 * USDC);
    (d, deal, b)
}

#[test]
fn p10_p28_settling_twice_is_deal_not_open() {
    let mut env = Env::new();
    let (d, deal, b) = open_deal(&mut env);
    let args = env.args(ONE_USD_E18);
    assert_ok(&env.take(&d, &deal, &b, 1_000 * USDC, &args));

    // P10: replay the identical attestation.
    assert_err(
        &env.take(&d, &deal, &b, 1_000 * USDC, &args),
        MidpointError::DealNotOpen,
    );
    // P28: a fresh attestation from a second buyer.
    let b2 = env.buyer_for(&d, 10_000 * USDC);
    env.advance(5);
    let args2 = env.args(ONE_USD_E18);
    assert_err(
        &env.take(&d, &deal, &b2, 1_000 * USDC, &args2),
        MidpointError::DealNotOpen,
    );
    assert_eq!(env.token_balance(&b2.usdc), 10_000 * USDC);
}

#[test]
fn p23_payment_above_buyer_maximum() {
    let mut env = Env::new();
    let (d, deal, b) = open_deal(&mut env);
    let args = env.args(ONE_USD_E18);
    assert_err(
        &env.take(&d, &deal, &b, 1_000 * USDC - 1, &args),
        MidpointError::MaxPaymentExceeded,
    );
    // The exact amount is accepted.
    assert_ok(&env.take(&d, &deal, &b, 1_000 * USDC, &args));
}

#[test]
fn p24_payment_below_seller_minimum() {
    let mut env = Env::new();
    let (d, deal, b) = open_deal(&mut env);
    // $0.899999 per token: 899.999 USDC, below the 900 USDC minimum.
    let args = env.args(899_999_000_000_000_000);
    assert_err(
        &env.take(&d, &deal, &b, u64::MAX, &args),
        MidpointError::MinProceedsNotMet,
    );
    // $0.90 exactly meets it.
    let args = env.args(900_000_000_000_000_000);
    assert_ok(&env.take(&d, &deal, &b, u64::MAX, &args));
    assert_eq!(env.token_balance(&d.seller_usdc), 900 * USDC);
}

#[test]
fn p26_payment_overflow() {
    let mut env = Env::new();
    // u64::MAX whole tokens (0 decimals) at the maximum price.
    let d = env.seller_with(MintSpec::classic(0), u64::MAX);
    let p = DealParams::new(env.now(), u64::MAX, 1);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    let b = env.buyer_for(&d, 0);
    let args = env.args(midpoint::constants::MAX_PRICE_E18);
    assert_err(
        &env.take(&d, &deal, &b, u64::MAX, &args),
        MidpointError::PaymentOverflow,
    );
}

#[test]
fn zero_payment_is_rejected() {
    let mut env = Env::new();
    // One base unit of a 12-decimal token at $1: 10^-6 USDC rounds to zero.
    let d = env.seller_with(MintSpec::classic(12), 1);
    let p = DealParams::new(env.now(), 1, 1);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    let b = env.buyer_for(&d, USDC);
    let args = env.args(ONE_USD_E18);
    assert_err(
        &env.take(&d, &deal, &b, u64::MAX, &args),
        MidpointError::ZeroPayment,
    );
}

#[test]
fn buyer_without_enough_usdc_reverts_everything() {
    let mut env = Env::new();
    let amount = 1_000 * 10u64.pow(6);
    let d = env.seller_with(MintSpec::classic(6), amount);
    let p = DealParams::new(env.now(), amount, 900 * USDC);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    let b = env.buyer_for(&d, 999 * USDC);
    let args = env.args(ONE_USD_E18);
    let res = env.take(&d, &deal, &b, 1_000 * USDC, &args);
    assert_code(&res, SPL_INSUFFICIENT_FUNDS, "InsufficientFunds");
    // Nothing moved.
    assert_eq!(env.token_balance(&b.usdc), 999 * USDC);
    assert_eq!(env.token_balance(&vault_pda(&deal)), amount);
    assert_eq!(env.deal(&deal).status, DealStatus::Open);
}

#[test]
fn tokens_donated_to_the_vault_go_to_the_buyer() {
    let mut env = Env::new();
    let amount = 1_000 * 10u64.pow(6);
    let mint_spec = MintSpec {
        revoke_mint_authority: false,
        ..MintSpec::classic(6)
    };
    // Keep the mint authority long enough to mint the donation, then revoke.
    let mint = env.create_mint(mint_spec);
    let seller = env.funded();
    let seller_tokens = env.token_account_with(&mint, &seller.pubkey(), amount);
    let donor = env.funded();
    let donor_tokens = env.token_account_with(&mint, &donor.pubkey(), 77);
    env.revoke_mint_authority(&mint);
    let seller_usdc = env.usdc_account_with(&seller.pubkey(), 0);
    let d = DealSetup {
        seller,
        mint,
        seller_tokens,
        seller_usdc,
    };
    let p = DealParams::new(env.now(), amount, 900 * USDC);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);

    // Anyone can send tokens to the vault; it must not lock the deal.
    let ix = anchor_spl::token_2022::spl_token_2022::instruction::transfer_checked(
        &d.mint.program,
        &donor_tokens,
        &d.mint.key,
        &vault_pda(&deal),
        &donor.pubkey(),
        &[],
        77,
        6,
    )
    .unwrap();
    assert_ok(&env.send(&[ix], &[&donor]));

    let b = env.buyer_for(&d, 10_000 * USDC);
    let args = env.args(ONE_USD_E18);
    // The price covers the escrowed amount only; the donation rides along.
    assert_ok(&env.take(&d, &deal, &b, 1_000 * USDC, &args));
    assert_eq!(env.token_balance(&b.tokens), amount + 77);
    assert_eq!(env.deal(&deal).payment_usdc, 1_000 * USDC);
    assert!(!env.exists(&vault_pda(&deal)));
}

#[test]
fn prefunded_vault_address_does_not_block_create_deal() {
    let mut env = Env::new();
    let amount = 1_000 * 10u64.pow(6);
    let d = env.seller_with(MintSpec::classic(6), amount);
    let p = DealParams::new(env.now(), amount, 900 * USDC);
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);

    // Someone sends lamports to the future vault address first.
    let griefer = env.funded();
    let ix = anchor_lang::solana_program::system_instruction::transfer(
        &griefer.pubkey(),
        &vault_pda(&deal),
        1_000_000,
    );
    assert_ok(&env.send(&[ix], &[&griefer]));

    assert_ok(&env.create_deal(&d, &p));
    assert_eq!(env.token_balance(&vault_pda(&deal)), amount);
    let b = env.buyer_for(&d, 10_000 * USDC);
    let args = env.args(ONE_USD_E18);
    assert_ok(&env.take(&d, &deal, &b, 1_000 * USDC, &args));
}

#[test]
fn take_fits_the_default_compute_budget() {
    let mut env = Env::new();
    let (d, deal, b) = open_deal(&mut env);
    let args = env.args(ONE_USD_E18);
    let meta = env
        .take(&d, &deal, &b, 1_000 * USDC, &args)
        .expect("settles");
    // Default per-instruction budget is 200,000; keep generous headroom.
    assert!(
        meta.compute_units_consumed < 100_000,
        "take used {} compute units",
        meta.compute_units_consumed
    );
    println!("take compute units: {}", meta.compute_units_consumed);
}
