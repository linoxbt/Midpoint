//! Token-2022 paths beyond `take`: deal cancel, buy requests (create, fill,
//! cancel), and the refusal of every mint extension the program does not
//! allow, for deals and bids. Without the `token2022` feature every
//! Token-2022 mint is refused outright (UnsupportedTokenProgram).

mod common;

#[cfg(feature = "token2022")]
use anchor_spl::token_2022::spl_token_2022;
use common::*;
use midpoint::errors::MidpointError;
#[cfg(feature = "token2022")]
use midpoint::state::DealStatus;
use solana_signer::Signer;

const DECIMALS: u8 = 9;
const AMOUNT: u64 = 500 * 1_000_000_000; // 500 tokens
#[cfg(feature = "token2022")]
const PAY: u64 = 500 * USDC; // at $1

fn metadata_mint() -> MintSpec {
    MintSpec {
        metadata: true,
        ..MintSpec::token2022(DECIMALS)
    }
}

/// The error a Token-2022 mint with a refused extension gets.
fn refused() -> MidpointError {
    if cfg!(feature = "token2022") {
        MidpointError::UnsupportedTokenExtension
    } else {
        MidpointError::UnsupportedTokenProgram
    }
}

fn with_extension(extra: ExtraExtension) -> MintSpec {
    MintSpec {
        extra: Some(extra),
        ..MintSpec::token2022(6)
    }
}

#[test]
fn every_other_extension_is_refused_for_deals() {
    for extra in ExtraExtension::ALL {
        let mut env = Env::new();
        let d = env.seller_with(with_extension(extra), AMOUNT);
        let p = DealParams::new(env.now(), AMOUNT, USDC);
        let res = env.create_deal(&d, &p);
        assert_code(&res, code(refused()), &format!("{extra:?}"));
        assert_eq!(env.token_balance(&d.seller_tokens), AMOUNT);
        assert!(!env.exists(&deal_pda(&d.seller.pubkey(), p.deal_id)));
    }
}

#[test]
fn every_other_extension_is_refused_for_bids() {
    for extra in ExtraExtension::ALL {
        let mut env = Env::new();
        let s = env.bidder_with(with_extension(extra), 2_000 * USDC);
        env.seal(&s);
        let p = BidParams::new(env.now(), AMOUNT, 1_000 * USDC);
        let res = env.create_bid(&s, &p);
        assert_code(&res, code(refused()), &format!("{extra:?}"));
        assert_eq!(env.token_balance(&s.buyer_usdc), 2_000 * USDC);
        assert!(!env.exists(&bid_pda(&s.buyer.pubkey(), p.bid_id)));
    }
}

#[cfg(feature = "token2022")]
#[test]
fn token2022_deal_cancel_returns_the_tokens() {
    let mut env = Env::new();
    let d = env.seller_with(metadata_mint(), AMOUNT);
    let p = DealParams::new(env.now(), AMOUNT, 400 * USDC);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    assert_eq!(env.token_balance(&d.seller_tokens), 0);
    assert_eq!(env.deal(&deal).token_program, spl_token_2022::ID);

    assert_ok(&env.cancel(&d, &deal));
    assert_eq!(env.token_balance(&d.seller_tokens), AMOUNT);
    assert_eq!(env.deal(&deal).status, DealStatus::Cancelled);
    assert!(!env.exists(&vault_pda(&deal)));
}

#[cfg(feature = "token2022")]
#[test]
fn token2022_bid_fill_delivers_the_tokens() {
    let mut env = Env::new();
    let escrow = 600 * USDC;
    let s = env.bidder_with(metadata_mint(), 1_000 * USDC);
    let f = env.filler_for(&s, AMOUNT);
    env.seal(&s);
    let p = BidParams::new(env.now(), AMOUNT, escrow);
    assert_ok(&env.create_bid(&s, &p));
    let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);
    assert_eq!(env.bid(&bid).token_program, spl_token_2022::ID);

    let args = env.args(ONE_USD_E18);
    assert_ok(&env.fill_bid(&s, &bid, &f, PAY, &args));
    assert_eq!(env.token_balance(&s.buyer_tokens), AMOUNT);
    assert_eq!(env.token_balance(&f.tokens), 0);
    assert_eq!(env.token_balance(&f.usdc), PAY);
    // The unused escrow goes back to the buyer.
    assert_eq!(env.token_balance(&s.buyer_usdc), 1_000 * USDC - PAY);
    assert_eq!(env.bid(&bid).status, DealStatus::Settled);
}

#[cfg(feature = "token2022")]
#[test]
fn token2022_bid_cancel_refunds_the_escrow() {
    let mut env = Env::new();
    let s = env.bidder_with(metadata_mint(), 1_000 * USDC);
    env.seal(&s);
    let p = BidParams::new(env.now(), AMOUNT, 600 * USDC);
    assert_ok(&env.create_bid(&s, &p));
    let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);
    assert_eq!(env.token_balance(&s.buyer_usdc), 400 * USDC);

    assert_ok(&env.cancel_bid(&s, &bid));
    assert_eq!(env.token_balance(&s.buyer_usdc), 1_000 * USDC);
    assert_eq!(env.bid(&bid).status, DealStatus::Cancelled);
    assert!(!env.exists(&bid_vault_pda(&bid)));
}

#[cfg(not(feature = "token2022"))]
#[test]
fn without_the_feature_token2022_bids_are_refused() {
    let mut env = Env::new();
    let s = env.bidder_with(metadata_mint(), 1_000 * USDC);
    env.seal(&s);
    let p = BidParams::new(env.now(), AMOUNT, 600 * USDC);
    assert_err(
        &env.create_bid(&s, &p),
        MidpointError::UnsupportedTokenProgram,
    );
}
