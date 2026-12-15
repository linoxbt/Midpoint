//! Signature and attestation suites: P4-P9, P11-P18.
//!
//! Each test starts from one open deal and a funded buyer, then breaks one
//! thing about the verify instruction or the attestation. A test that
//! expects a rejection also checks that nothing moved.

mod common;

use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use common::*;
use midpoint::attestation::offset;
use midpoint::constants::{
    GENESIS_HASH, MAX_ATTESTATION_AGE_SECS, MAX_ATTESTATION_TTL_SECS, MAX_FUTURE_SKEW_SECS,
    MESSAGE_LEN, METHOD_CANDLE_VWAP_BOUND, MIN_LIQUIDITY_USD_CENTS,
};
use midpoint::errors::MidpointError;
use midpoint::state::DealStatus;
use midpoint::AttestationArgs;
use solana_keypair::Keypair;
use solana_signer::Signer;

const AMOUNT: u64 = 1_000_000_000; // 1,000 tokens, 6 decimals
const PAY: u64 = 1_000 * USDC; // at $1
const FUNDS: u64 = 10_000 * USDC;

struct Case {
    env: Env,
    d: DealSetup,
    deal: Pubkey,
    b: BuyerSetup,
}

impl Case {
    fn new() -> Self {
        let mut env = Env::new();
        let d = env.seller_with(MintSpec::classic(6), AMOUNT);
        let p = DealParams::new(env.now(), AMOUNT, 900 * USDC);
        assert_ok(&env.create_deal(&d, &p));
        let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
        let b = env.buyer_for(&d, FUNDS);
        Self { env, d, deal, b }
    }

    fn args(&self) -> AttestationArgs {
        self.env.args(ONE_USD_E18)
    }

    fn message(&self, args: &AttestationArgs) -> [u8; MESSAGE_LEN] {
        self.env.message_for(&self.deal, args)
    }

    fn take_ix(&self, args: &AttestationArgs) -> Instruction {
        self.env.take_ix(&self.d, &self.deal, &self.b, PAY, args)
    }

    /// Sends `ixs` signed by the buyer.
    fn send(&mut self, ixs: &[Instruction]) -> TxResult {
        let buyer = self.b.buyer.insecure_clone();
        self.env.send(ixs, &[&buyer])
    }

    /// Verify instruction built from `parts`, then `take` with `args`.
    fn send_with(&mut self, parts: &VerifyParts, args: &AttestationArgs) -> TxResult {
        let ixs = [parts.ix(), self.take_ix(args)];
        self.send(&ixs)
    }

    fn signed(&self, args: &AttestationArgs) -> VerifyParts {
        VerifyParts::signed(&self.env.attester, &self.message(args))
    }

    #[track_caller]
    fn assert_untouched(&self) {
        assert_eq!(self.env.token_balance(&self.b.usdc), FUNDS);
        assert_eq!(self.env.token_balance(&vault_pda(&self.deal)), AMOUNT);
        assert_eq!(self.env.deal(&self.deal).status, DealStatus::Open);
    }
}

/// The precompile rejects the transaction at the verify instruction, index 0.
#[track_caller]
fn assert_precompile_failure(res: &TxResult) {
    let (index, _) = instruction_error(res)
        .unwrap_or_else(|| panic!("expected an instruction error, got {res:?}"));
    assert_eq!(
        index, 0,
        "the verify instruction must be the one that fails"
    );
}

#[test]
fn baseline_valid_attestation_settles() {
    let mut c = Case::new();
    let args = c.args();
    let parts = c.signed(&args);
    assert_ok(&c.send_with(&parts, &args));
}

#[test]
fn p4_invalid_signature_fails_at_precompile() {
    let mut c = Case::new();
    let args = c.args();
    let mut parts = c.signed(&args);
    parts.signature[10] ^= 0x01;
    assert_precompile_failure(&c.send_with(&parts, &args));
    c.assert_untouched();
}

#[test]
fn p5_signed_by_wrong_key() {
    let mut c = Case::new();
    let args = c.args();
    let impostor = Keypair::new();
    let parts = VerifyParts::signed(&impostor, &c.message(&args));
    assert_err(&c.send_with(&parts, &args), MidpointError::AttesterMismatch);
    c.assert_untouched();
}

#[test]
fn p6_price_byte_changed_after_signing_fails_at_precompile() {
    let mut c = Case::new();
    let args = c.args();
    let mut parts = c.signed(&args);
    parts.message[offset::PRICE_USD_E18] ^= 0x01;
    assert_precompile_failure(&c.send_with(&parts, &args));
    c.assert_untouched();
}

#[test]
fn p6_take_args_differ_from_signed_price() {
    let mut c = Case::new();
    let signed_args = c.args();
    let parts = c.signed(&signed_args);
    // Buyer claims a lower price than the attester signed.
    let mut claimed = signed_args.clone();
    claimed.price_usd_e18 -= 1;
    assert_err(
        &c.send_with(&parts, &claimed),
        MidpointError::MessageMismatch,
    );
    c.assert_untouched();
}

#[test]
fn p7_attestation_expired() {
    let mut c = Case::new();
    let mut args = c.args();
    // Shorter than the age limit, so expiry is what fails.
    args.expires_at = args.issued_at + 30;
    let parts = c.signed(&args);
    c.env.advance(31);
    assert_err(
        &c.send_with(&parts, &args),
        MidpointError::AttestationExpired,
    );
    // Exactly at expires_at it is already expired (now < expires_at).
    c.env.advance(-1);
    assert_err(
        &c.send_with(&parts, &args),
        MidpointError::AttestationExpired,
    );
    c.env.advance(-1);
    assert_ok(&c.send_with(&parts, &args));
}

#[test]
fn p8_attestation_from_the_future() {
    let mut c = Case::new();
    let mut args = c.args();
    args.issued_at = c.env.now() + 31;
    args.expires_at = args.issued_at + MAX_ATTESTATION_TTL_SECS;
    let parts = c.signed(&args);
    assert_err(
        &c.send_with(&parts, &args),
        MidpointError::AttestationFromFuture,
    );
    c.assert_untouched();

    // 30 seconds of clock skew is allowed (expiring within the TTL of now).
    args.issued_at = c.env.now() + 30;
    args.expires_at = c.env.now() + MAX_ATTESTATION_TTL_SECS;
    let parts = c.signed(&args);
    assert_ok(&c.send_with(&parts, &args));
}

/// S13: issued ahead of the clock, a signature with a valid signed lifetime
/// would stay usable for TTL + skew seconds. Settlement caps expires_at at
/// now + MAX_ATTESTATION_TTL_SECS, for `take` and `fill_bid` alike.
#[test]
fn s13_a_signature_is_usable_for_at_most_the_ttl() {
    let ahead = |now: i64, skew: i64, extra: i64| {
        move |a: &mut AttestationArgs| {
            a.issued_at = now + skew;
            a.expires_at = now + MAX_ATTESTATION_TTL_SECS + extra;
        }
    };
    for skew in [1, MAX_FUTURE_SKEW_SECS] {
        // take
        let mut c = Case::new();
        let now = c.env.now();
        let mut args = c.args();
        ahead(now, skew, skew)(&mut args);
        assert_eq!(args.expires_at - args.issued_at, MAX_ATTESTATION_TTL_SECS);
        let parts = c.signed(&args);
        assert_err(
            &c.send_with(&parts, &args),
            MidpointError::AttestationTtlTooLong,
        );
        c.assert_untouched();
        ahead(now, skew, 0)(&mut args);
        let parts = c.signed(&args);
        assert_ok(&c.send_with(&parts, &args));

        // fill_bid
        let mut env = Env::new();
        let s = env.bidder_with(MintSpec::classic(6), FUNDS);
        let f = env.filler_for(&s, AMOUNT);
        env.seal(&s);
        let p = BidParams::new(env.now(), AMOUNT, 1_200 * USDC);
        assert_ok(&env.create_bid(&s, &p));
        let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);
        let mut args = env.args(ONE_USD_E18);
        ahead(env.now(), skew, skew)(&mut args);
        assert_err(
            &env.fill_bid(&s, &bid, &f, 0, &args),
            MidpointError::AttestationTtlTooLong,
        );
        assert_eq!(env.bid(&bid).status, DealStatus::Open);
        ahead(env.now(), skew, 0)(&mut args);
        assert_ok(&env.fill_bid(&s, &bid, &f, 0, &args));
    }
}

#[test]
fn p9_ttl_longer_than_the_maximum() {
    let mut c = Case::new();
    let mut args = c.args();
    args.expires_at = args.issued_at + MAX_ATTESTATION_TTL_SECS + 1;
    let parts = c.signed(&args);
    assert_err(
        &c.send_with(&parts, &args),
        MidpointError::AttestationTtlTooLong,
    );
    c.assert_untouched();

    args.expires_at = args.issued_at + MAX_ATTESTATION_TTL_SECS;
    let parts = c.signed(&args);
    assert_ok(&c.send_with(&parts, &args));
}

#[test]
fn unsupported_method_window_or_pool_count() {
    for tweak in [
        |a: &mut AttestationArgs| a.method = 0,
        |a: &mut AttestationArgs| a.method = 3,
        |a: &mut AttestationArgs| a.window_secs = 900,
        |a: &mut AttestationArgs| a.pool_count = 0,
    ] {
        let mut c = Case::new();
        let mut args = c.args();
        tweak(&mut args);
        let parts = c.signed(&args);
        assert_err(
            &c.send_with(&parts, &args),
            MidpointError::UnsupportedMethod,
        );
        c.assert_untouched();
    }
}

/// Method 2 (`pools_hash` also binds the logged source hashes) settles deals
/// and bids exactly like method 1; method 3 is refused for both.
#[test]
fn method_2_is_accepted_and_method_3_refused() {
    let mut c = Case::new();
    let mut args = c.args();
    args.method = METHOD_CANDLE_VWAP_BOUND;
    let parts = c.signed(&args);
    assert_ok(&c.send_with(&parts, &args));
    assert_eq!(
        c.env.deal(&c.deal).attestation_digest,
        midpoint::attestation::message_digest(&c.message(&args))
    );

    let mut env = Env::new();
    let s = env.bidder_with(MintSpec::classic(6), FUNDS);
    let f = env.filler_for(&s, 2 * AMOUNT);
    env.seal(&s);
    let p = BidParams::new(env.now(), AMOUNT, 1_200 * USDC);
    assert_ok(&env.create_bid(&s, &p));
    let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);
    let mut args = env.args(ONE_USD_E18);
    args.method = 3;
    assert_err(
        &env.fill_bid(&s, &bid, &f, 0, &args),
        MidpointError::UnsupportedMethod,
    );
    args.method = METHOD_CANDLE_VWAP_BOUND;
    assert_ok(&env.fill_bid(&s, &bid, &f, 0, &args));
}

#[test]
fn p11_attestation_for_deal_a_used_on_deal_b() {
    // Two deals that differ only in their address: same seller, same mint,
    // same terms, created in the same second. Only the deal key in the
    // message can tell them apart.
    let mut env = Env::new();
    let d = env.seller_with(MintSpec::classic(6), 2 * AMOUNT);
    let mut p = DealParams::new(env.now(), AMOUNT, 900 * USDC);
    assert_ok(&env.create_deal(&d, &p));
    p.deal_id = 2;
    assert_ok(&env.create_deal(&d, &p));
    let deal_a = deal_pda(&d.seller.pubkey(), 1);
    let deal_b = deal_pda(&d.seller.pubkey(), 2);
    assert_eq!(env.deal(&deal_a).created_at, env.deal(&deal_b).created_at);

    let b = env.buyer_for(&d, FUNDS);
    let args = env.args(ONE_USD_E18);
    let verify = ed25519_ix(&env.attester, &env.message_for(&deal_a, &args));
    let take_b = env.take_ix(&d, &deal_b, &b, PAY, &args);
    let buyer = b.buyer.insecure_clone();
    assert_err(
        &env.send(&[verify, take_b], &[&buyer]),
        MidpointError::MessageMismatch,
    );
    assert_eq!(env.token_balance(&vault_pda(&deal_b)), AMOUNT);
    assert_eq!(env.token_balance(&b.usdc), FUNDS);
}

/// Signs a message built for the wrong context and submits it for the deal.
fn wrong_context(build: impl Fn(&Case, &AttestationArgs) -> [u8; MESSAGE_LEN]) {
    let mut c = Case::new();
    let args = c.args();
    let msg = build(&c, &args);
    let parts = VerifyParts::signed(&c.env.attester, &msg);
    assert_err(&c.send_with(&parts, &args), MidpointError::MessageMismatch);
    c.assert_untouched();
}

#[test]
fn p12_wrong_mint_in_message() {
    wrong_context(|c, args| {
        let deal = c.env.deal(&c.deal);
        encode(
            &GENESIS_HASH,
            &midpoint::ID,
            &c.deal,
            &Pubkey::new_unique(),
            deal.created_at,
            args,
        )
    });
}

#[test]
fn p13_wrong_genesis_hash_in_message() {
    wrong_context(|c, args| {
        let deal = c.env.deal(&c.deal);
        let mainnet: [u8; 32] = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
            .parse::<Pubkey>()
            .unwrap()
            .to_bytes();
        encode(
            &mainnet,
            &midpoint::ID,
            &c.deal,
            &deal.token_mint,
            deal.created_at,
            args,
        )
    });
}

#[test]
fn p14_wrong_program_id_in_message() {
    wrong_context(|c, args| {
        let deal = c.env.deal(&c.deal);
        encode(
            &GENESIS_HASH,
            &Pubkey::new_unique(),
            &c.deal,
            &deal.token_mint,
            deal.created_at,
            args,
        )
    });
}

#[test]
fn wrong_created_at_in_message() {
    wrong_context(|c, args| {
        let deal = c.env.deal(&c.deal);
        encode(
            &GENESIS_HASH,
            &midpoint::ID,
            &c.deal,
            &deal.token_mint,
            deal.created_at - 1,
            args,
        )
    });
}

#[test]
fn p15_offsets_name_an_explicit_instruction_index() {
    // Index 0 is the verify instruction itself, so the precompile accepts it;
    // `take` still insists on u16::MAX.
    for field in 0..3 {
        let mut c = Case::new();
        let args = c.args();
        let mut parts = c.signed(&args);
        match field {
            0 => parts.sig_ix = 0,
            1 => parts.pk_ix = 0,
            _ => parts.msg_ix = 0,
        }
        assert_err(
            &c.send_with(&parts, &args),
            MidpointError::InvalidEd25519Instruction,
        );
        c.assert_untouched();
    }
}

#[test]
fn p15_offsets_point_into_another_verify_instruction() {
    // A valid verify instruction at index 0 carries the real key, signature
    // and message. The instruction right before `take` points all three of
    // its offsets at index 0 and carries a decoy in its own data.
    let mut c = Case::new();
    let args = c.args();
    let real = c.signed(&args);
    let decoy_signer = Keypair::new();
    let mut pointer = VerifyParts::signed(&decoy_signer, &c.message(&args));
    pointer.sig_ix = 0;
    pointer.pk_ix = 0;
    pointer.msg_ix = 0;
    let ixs = [real.ix(), pointer.ix(), c.take_ix(&args)];
    assert_err(&c.send(&ixs), MidpointError::InvalidEd25519Instruction);
    c.assert_untouched();
}

#[test]
fn p16_two_signatures_in_the_verify_instruction() {
    let mut c = Case::new();
    let args = c.args();
    let msg = c.message(&args);
    let other = Keypair::new();
    let sig_a: [u8; 64] = c.env.attester.sign_message(&msg).into();
    let sig_b: [u8; 64] = other.sign_message(&msg).into();

    // Header: count, padding, two 14-byte offset blocks. Then pk_a, sig_a,
    // pk_b, sig_b, one shared message. Both signatures are genuine.
    let header = 2 + 14 * 2;
    let pk_a = header;
    let sig_a_off = pk_a + 32;
    let pk_b = sig_a_off + 64;
    let sig_b_off = pk_b + 32;
    let msg_off = sig_b_off + 64;
    let block = |sig: usize, pk: usize| {
        [sig, 0xFFFF, pk, 0xFFFF, msg_off, MESSAGE_LEN, 0xFFFF]
            .iter()
            .flat_map(|v| (*v as u16).to_le_bytes())
            .collect::<Vec<u8>>()
    };
    let mut data = vec![2u8, 0];
    data.extend(block(sig_a_off, pk_a));
    data.extend(block(sig_b_off, pk_b));
    data.extend_from_slice(c.env.attester.pubkey().as_ref());
    data.extend_from_slice(&sig_a);
    data.extend_from_slice(other.pubkey().as_ref());
    data.extend_from_slice(&sig_b);
    data.extend_from_slice(&msg);

    let ixs = [ed25519_raw_ix(data), c.take_ix(&args)];
    assert_err(&c.send(&ixs), MidpointError::InvalidEd25519Instruction);
    c.assert_untouched();
}

#[test]
fn verify_instruction_with_accounts_is_rejected() {
    let mut c = Case::new();
    let args = c.args();
    let mut verify = c.signed(&args).ix();
    verify
        .accounts
        .push(AccountMeta::new_readonly(Pubkey::new_unique(), false));
    let ixs = [verify, c.take_ix(&args)];
    assert_err(&c.send(&ixs), MidpointError::InvalidEd25519Instruction);
}

#[test]
fn wrong_message_length_is_rejected() {
    let mut c = Case::new();
    let args = c.args();
    // Sign and declare 231 bytes: the precompile is satisfied, `take` is not.
    let msg = c.message(&args);
    let parts = VerifyParts::signed(&c.env.attester, &msg[..MESSAGE_LEN - 1]);
    assert_err(
        &c.send_with(&parts, &args),
        MidpointError::InvalidEd25519Instruction,
    );
}

/// The attester signs 233 bytes whose first 232 are exactly the expected
/// message, and the verify instruction declares all 233. The precompile is
/// satisfied; `take` must refuse a message that is not exactly 232 bytes,
/// whatever it starts with (kills the `== MESSAGE_LEN` to `>=` mutant).
#[test]
fn signed_message_with_a_trailing_byte_is_rejected() {
    let mut c = Case::new();
    let args = c.args();
    let mut long = c.message(&args).to_vec();
    long.push(0);
    let parts = VerifyParts::signed(&c.env.attester, &long);
    assert_eq!(usize::from(parts.msg_len), MESSAGE_LEN + 1);
    assert_err(
        &c.send_with(&parts, &args),
        MidpointError::InvalidEd25519Instruction,
    );
    c.assert_untouched();
}

#[test]
fn p17_no_verify_instruction() {
    let mut c = Case::new();
    let args = c.args();
    let ixs = [c.take_ix(&args)];
    assert_err(&c.send(&ixs), MidpointError::MissingEd25519Instruction);
    c.assert_untouched();
}

#[test]
fn p17_verify_instruction_not_immediately_before_take() {
    let mut c = Case::new();
    let args = c.args();
    let buyer = c.b.buyer.pubkey();
    let spacer = anchor_lang::solana_program::system_instruction::transfer(&buyer, &buyer, 0);
    let ixs = [c.signed(&args).ix(), spacer, c.take_ix(&args)];
    assert_err(&c.send(&ixs), MidpointError::MissingEd25519Instruction);
    c.assert_untouched();
}

#[test]
fn p18_take_through_cpi_is_rejected() {
    let mut c = Case::new();
    let proxy_id = Pubkey::new_unique();
    let so = std::fs::read(cpi_proxy_so_path()).unwrap_or_else(|e| {
        panic!(
            "cannot read {} ({e}); build it: (cd test-programs/cpi-proxy && cargo build-sbf)",
            cpi_proxy_so_path().display()
        )
    });
    c.env.svm.add_program(proxy_id, &so).unwrap();

    let args = c.args();
    let take = c.take_ix(&args);
    let mut accounts = vec![AccountMeta::new_readonly(midpoint::ID, false)];
    accounts.extend(take.accounts.iter().cloned());
    let via_proxy = Instruction {
        program_id: proxy_id,
        accounts,
        data: take.data.clone(),
    };
    let ixs = [c.signed(&args).ix(), via_proxy];
    assert_err(&c.send(&ixs), MidpointError::NotTopLevel);
    c.assert_untouched();
}

/// S4: a signed price is a free option only for MAX_ATTESTATION_AGE_SECS.
#[test]
fn s4_attestation_issued_too_long_ago() {
    let mut c = Case::new();
    let args = c.args();
    let parts = c.signed(&args);
    // Still before expires_at, but issued more than the age limit ago.
    c.env.advance(MAX_ATTESTATION_AGE_SECS + 1);
    let mut late = args.clone();
    late.expires_at = c.env.now() + 1;
    let late_parts = c.signed(&late);
    assert_err(
        &c.send_with(&late_parts, &late),
        MidpointError::AttestationTooOld,
    );
    assert_err(
        &c.send_with(&parts, &args),
        MidpointError::AttestationTooOld,
    );
    c.assert_untouched();

    // At the age limit the TTL bound is what fails; one second inside both
    // limits is accepted.
    let mut edge = args.clone();
    edge.issued_at = c.env.now() - MAX_ATTESTATION_AGE_SECS;
    edge.expires_at = c.env.now() + 1;
    let edge_parts = c.signed(&edge);
    assert_err(
        &c.send_with(&edge_parts, &edge),
        MidpointError::AttestationTtlTooLong,
    );
    edge.issued_at = c.env.now() - (MAX_ATTESTATION_TTL_SECS - 1);
    let edge_parts = c.signed(&edge);
    assert_ok(&c.send_with(&edge_parts, &edge));
}

/// B18: an attestation that expires before it is issued.
#[test]
fn b18_attestation_expiring_before_it_is_issued() {
    for (issued, expires) in [(20, 10), (20, 20)] {
        let mut c = Case::new();
        let mut args = c.args();
        args.issued_at = c.env.now() + issued;
        args.expires_at = c.env.now() + expires;
        let parts = c.signed(&args);
        assert_err(
            &c.send_with(&parts, &args),
            MidpointError::AttestationWindowInvalid,
        );
        c.assert_untouched();
    }
}

/// S13: flags and liquidity must be values an honest signer could produce.
#[test]
fn s13_inconsistent_flags_or_low_liquidity() {
    type Tweak = fn(&mut AttestationArgs);
    let rejected: [(Tweak, MidpointError); 4] = [
        (|a| a.flags = 0b10, MidpointError::InvalidAttestationFlags),
        (|a| a.flags = 0b1, MidpointError::InvalidAttestationFlags),
        (|a| a.pool_count = 1, MidpointError::InvalidAttestationFlags),
        (
            |a| a.liquidity_usd_cents = MIN_LIQUIDITY_USD_CENTS - 1,
            MidpointError::LiquidityTooLow,
        ),
    ];
    for (tweak, want) in rejected {
        let mut c = Case::new();
        let mut args = c.args();
        tweak(&mut args);
        let parts = c.signed(&args);
        assert_err(&c.send_with(&parts, &args), want);
        c.assert_untouched();
    }

    // One pool with the single-pool flag, at exactly the minimum liquidity.
    let mut c = Case::new();
    let mut args = c.args();
    args.pool_count = 1;
    args.flags = 1;
    args.liquidity_usd_cents = MIN_LIQUIDITY_USD_CENTS;
    let parts = c.signed(&args);
    assert_ok(&c.send_with(&parts, &args));
}
