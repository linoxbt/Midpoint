//! The attestation: arguments to `take` and `fill_bid`, and the 232-byte
//! message the attester signs.
//!
//! Neither instruction parses the signed message. It rebuilds the exact bytes from
//! on-chain state plus its arguments and accepts only a byte-identical match,
//! so every field below is either on-chain state the attester cannot choose
//! (cluster, program, deal or bid, mint, creation time) or an argument the program
//! validates before computing the payment.
//!
//! Layout, version 1, all integers little-endian:
//!
//! | Offset | Size | Field                | Source in `take` (`fill_bid`)     |
//! |--------|------|----------------------|-----------------------------------|
//! | 0      | 16   | domain tag           | `DOMAIN_TAG`                      |
//! | 16     | 1    | version = 1          | `MESSAGE_VERSION`                 |
//! | 17     | 32   | cluster genesis hash | `GENESIS_HASH` (cluster feature)  |
//! | 49     | 32   | program ID           | `crate::ID`                       |
//! | 81     | 32   | deal (or bid) PDA    | `deal.key()` (`bid.key()`)        |
//! | 113    | 32   | token mint           | `deal.token_mint` (`bid.…`)       |
//! | 145    | 8    | created_at, i64      | `deal.created_at` (`bid.…`)       |
//! | 153    | 16   | price_usd_e18, u128  | argument                          |
//! | 169    | 8    | liquidity cents, u64 | argument                          |
//! | 177    | 1    | pool_count, u8       | argument                          |
//! | 178    | 32   | pools_hash           | argument                          |
//! | 210    | 1    | method, u8           | argument (must be 1 or 2)         |
//! | 211    | 1    | flags, u8            | argument (bit 0: single pool)     |
//! | 212    | 4    | window_secs, u32     | argument (must equal 1800)        |
//! | 216    | 8    | issued_at, i64       | argument                          |
//! | 224    | 8    | expires_at, i64      | argument                          |

use anchor_lang::prelude::*;

use crate::constants::{
    DOMAIN_TAG, GENESIS_HASH, MAX_ATTESTATION_AGE_SECS, MAX_ATTESTATION_TTL_SECS,
    MAX_FUTURE_SKEW_SECS, MESSAGE_LEN, MESSAGE_VERSION, METHOD_CANDLE_VWAP,
    METHOD_CANDLE_VWAP_BOUND, MIN_LIQUIDITY_USD_CENTS, WINDOW_SECS,
};
use crate::ed25519::verify_attestation_ix;
use crate::errors::MidpointError;
use crate::state::{Bid, Config, Deal};

/// What the attester vouches for. Passed to `take` alongside the Ed25519
/// verify instruction that signs the message built from it.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct AttestationArgs {
    /// USD per one whole token x 10^18 (volume-weighted candle-price estimate).
    pub price_usd_e18: u128,
    /// Combined reserves of the qualifying pools, in US cents.
    pub liquidity_usd_cents: u64,
    pub pool_count: u8,
    /// SHA-256 over the qualifying pools; see `packages/core/src/pools.ts`.
    pub pools_hash: [u8; 32],
    /// 1 = volume-weighted candle estimate over 30 one-minute candles;
    /// 2 = the same, with `pools_hash` also binding the logged source hashes.
    pub method: u8,
    /// Bit 0: only one pool qualified, so no cross-pool check was possible.
    pub flags: u8,
    pub window_secs: u32,
    pub issued_at: i64,
    pub expires_at: i64,
}

/// Bit 0 of `AttestationArgs::flags`.
pub const FLAG_SINGLE_POOL: u8 = 1 << 0;

/// Byte offset of each field in the message.
pub mod offset {
    pub const DOMAIN_TAG: usize = 0;
    pub const VERSION: usize = 16;
    pub const GENESIS_HASH: usize = 17;
    pub const PROGRAM_ID: usize = 49;
    pub const DEAL: usize = 81;
    pub const TOKEN_MINT: usize = 113;
    pub const CREATED_AT: usize = 145;
    pub const PRICE_USD_E18: usize = 153;
    pub const LIQUIDITY_USD_CENTS: usize = 169;
    pub const POOL_COUNT: usize = 177;
    pub const POOLS_HASH: usize = 178;
    pub const METHOD: usize = 210;
    pub const FLAGS: usize = 211;
    pub const WINDOW_SECS: usize = 212;
    pub const ISSUED_AT: usize = 216;
    pub const EXPIRES_AT: usize = 224;
}

// The fields tile the message exactly: each starts where the previous one ends.
const _: () = {
    use offset::*;
    assert!(DOMAIN_TAG + 16 == VERSION);
    assert!(VERSION + 1 == GENESIS_HASH);
    assert!(GENESIS_HASH + 32 == PROGRAM_ID);
    assert!(PROGRAM_ID + 32 == DEAL);
    assert!(DEAL + 32 == TOKEN_MINT);
    assert!(TOKEN_MINT + 32 == CREATED_AT);
    assert!(CREATED_AT + 8 == PRICE_USD_E18);
    assert!(PRICE_USD_E18 + 16 == LIQUIDITY_USD_CENTS);
    assert!(LIQUIDITY_USD_CENTS + 8 == POOL_COUNT);
    assert!(POOL_COUNT + 1 == POOLS_HASH);
    assert!(POOLS_HASH + 32 == METHOD);
    assert!(METHOD + 1 == FLAGS);
    assert!(FLAGS + 1 == WINDOW_SECS);
    assert!(WINDOW_SECS + 4 == ISSUED_AT);
    assert!(ISSUED_AT + 8 == EXPIRES_AT);
    assert!(EXPIRES_AT + 8 == crate::constants::MESSAGE_LEN);
};

/// Encodes a version-1 message from explicit inputs. Pure, for tests and
/// tooling; `take` uses `build_message`, which supplies the cluster and
/// program from compile-time constants.
pub fn encode_message(
    genesis_hash: &[u8; 32],
    program_id: &Pubkey,
    deal: &Pubkey,
    token_mint: &Pubkey,
    created_at: i64,
    args: &AttestationArgs,
) -> [u8; MESSAGE_LEN] {
    let mut m = [0u8; MESSAGE_LEN];
    let mut put = |at: usize, bytes: &[u8]| m[at..at + bytes.len()].copy_from_slice(bytes);
    put(offset::DOMAIN_TAG, &DOMAIN_TAG);
    put(offset::VERSION, &[MESSAGE_VERSION]);
    put(offset::GENESIS_HASH, genesis_hash);
    put(offset::PROGRAM_ID, program_id.as_ref());
    put(offset::DEAL, deal.as_ref());
    put(offset::TOKEN_MINT, token_mint.as_ref());
    put(offset::CREATED_AT, &created_at.to_le_bytes());
    put(offset::PRICE_USD_E18, &args.price_usd_e18.to_le_bytes());
    put(
        offset::LIQUIDITY_USD_CENTS,
        &args.liquidity_usd_cents.to_le_bytes(),
    );
    put(offset::POOL_COUNT, &[args.pool_count]);
    put(offset::POOLS_HASH, &args.pools_hash);
    put(offset::METHOD, &[args.method]);
    put(offset::FLAGS, &[args.flags]);
    put(offset::WINDOW_SECS, &args.window_secs.to_le_bytes());
    put(offset::ISSUED_AT, &args.issued_at.to_le_bytes());
    put(offset::EXPIRES_AT, &args.expires_at.to_le_bytes());
    m
}

/// The message `take` expects for `deal` on this cluster and program.
pub fn build_message(deal_key: &Pubkey, deal: &Deal, args: &AttestationArgs) -> [u8; MESSAGE_LEN] {
    encode_message(
        &GENESIS_HASH,
        &crate::ID,
        deal_key,
        &deal.token_mint,
        deal.created_at,
        args,
    )
}

/// The message for a bid: the same layout, with the bid PDA in the "deal"
/// field. Bid and deal PDAs come from different seeds, so a signature for one
/// can never verify for the other.
pub fn build_bid_message(bid_key: &Pubkey, bid: &Bid, args: &AttestationArgs) -> [u8; MESSAGE_LEN] {
    encode_message(
        &GENESIS_HASH,
        &crate::ID,
        bid_key,
        &bid.token_mint,
        bid.created_at,
        args,
    )
}

/// Steps 3 and 4 of `take` and `fill_bid`: the Ed25519 instruction before
/// this one carries the active attester's signature over exactly `message`
/// (see `ed25519.rs`), and the signed terms pass `check_terms`.
pub fn check_attestation(
    instructions: &AccountInfo,
    config: &Config,
    now: i64,
    message: &[u8; MESSAGE_LEN],
    args: &AttestationArgs,
) -> Result<()> {
    verify_attestation_ix(instructions, &config.active_attester(now), message)?;
    check_terms(now, args)
}

/// Rules every settlement applies to a verified attestation, in this order:
///
/// | Rule                                                    | Error                    |
/// |---------------------------------------------------------|--------------------------|
/// | issued_at <= now + MAX_FUTURE_SKEW_SECS                 | AttestationFromFuture    |
/// | issued_at >= now - MAX_ATTESTATION_AGE_SECS             | AttestationTooOld        |
/// | now < expires_at                                        | AttestationExpired       |
/// | issued_at < expires_at                                  | AttestationWindowInvalid |
/// | expires_at - issued_at <= MAX_ATTESTATION_TTL_SECS      | AttestationTtlTooLong    |
/// | expires_at <= now + MAX_ATTESTATION_TTL_SECS            | AttestationTtlTooLong    |
/// | method 1 or 2, window 1800 s, pool_count >= 1           | UnsupportedMethod        |
/// | flags only bit 0, set exactly when pool_count == 1      | InvalidAttestationFlags  |
/// | liquidity_usd_cents >= MIN_LIQUIDITY_USD_CENTS          | LiquidityTooLow          |
///
/// The last two are sanity checks on values the signer computes: a
/// signer that passed its own guards always satisfies them.
pub fn check_terms(now: i64, args: &AttestationArgs) -> Result<()> {
    let latest_issue = now
        .checked_add(MAX_FUTURE_SKEW_SECS)
        .ok_or(MidpointError::AttestationFromFuture)?;
    require!(
        args.issued_at <= latest_issue,
        MidpointError::AttestationFromFuture
    );
    let earliest_issue = now
        .checked_sub(MAX_ATTESTATION_AGE_SECS)
        .ok_or(MidpointError::AttestationTooOld)?;
    require!(
        args.issued_at >= earliest_issue,
        MidpointError::AttestationTooOld
    );
    require!(now < args.expires_at, MidpointError::AttestationExpired);
    require!(
        args.issued_at < args.expires_at,
        MidpointError::AttestationWindowInvalid
    );
    let ttl = args
        .expires_at
        .checked_sub(args.issued_at)
        .ok_or(MidpointError::AttestationTtlTooLong)?;
    require!(
        ttl <= MAX_ATTESTATION_TTL_SECS,
        MidpointError::AttestationTtlTooLong
    );
    // Remaining life at settlement: with issued_at up to MAX_FUTURE_SKEW_SECS
    // ahead, the signed lifetime alone would leave a signature usable for
    // TTL + skew seconds on the on-chain clock (audit S13).
    let latest_expiry = now
        .checked_add(MAX_ATTESTATION_TTL_SECS)
        .ok_or(MidpointError::AttestationTtlTooLong)?;
    require!(
        args.expires_at <= latest_expiry,
        MidpointError::AttestationTtlTooLong
    );
    require!(
        (args.method == METHOD_CANDLE_VWAP || args.method == METHOD_CANDLE_VWAP_BOUND)
            && args.window_secs == WINDOW_SECS
            && args.pool_count >= 1,
        MidpointError::UnsupportedMethod
    );
    let single_pool = args.flags & FLAG_SINGLE_POOL != 0;
    require!(
        args.flags & !FLAG_SINGLE_POOL == 0 && single_pool == (args.pool_count == 1),
        MidpointError::InvalidAttestationFlags
    );
    require!(
        args.liquidity_usd_cents >= MIN_LIQUIDITY_USD_CENTS,
        MidpointError::LiquidityTooLow
    );
    Ok(())
}

/// SHA-256 of a message, recorded on the deal or bid as `attestation_digest`.
pub fn message_digest(message: &[u8; MESSAGE_LEN]) -> [u8; 32] {
    solana_sha256_hasher::hash(message).to_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args() -> AttestationArgs {
        AttestationArgs {
            price_usd_e18: 0x0102_0304_0506_0708_090a_0b0c_0d0e_0f10,
            liquidity_usd_cents: 0x1112_1314_1516_1718,
            pool_count: 3,
            pools_hash: [0xab; 32],
            method: 1,
            flags: FLAG_SINGLE_POOL,
            window_secs: 1_800,
            issued_at: -2,
            expires_at: 178,
        }
    }

    #[test]
    fn fields_land_at_their_offsets() {
        let (deal, mint) = (
            Pubkey::new_from_array([7; 32]),
            Pubkey::new_from_array([9; 32]),
        );
        let m = encode_message(&[5; 32], &crate::ID, &deal, &mint, -1, &args());
        assert_eq!(&m[..16], b"MIDPOINT_ATTEST\0");
        assert_eq!(m[offset::VERSION], 1);
        assert_eq!(&m[offset::GENESIS_HASH..offset::PROGRAM_ID], &[5; 32]);
        assert_eq!(&m[offset::PROGRAM_ID..offset::DEAL], crate::ID.as_ref());
        assert_eq!(&m[offset::DEAL..offset::TOKEN_MINT], &[7; 32]);
        assert_eq!(&m[offset::TOKEN_MINT..offset::CREATED_AT], &[9; 32]);
        assert_eq!(&m[offset::CREATED_AT..offset::PRICE_USD_E18], &[0xff; 8]);
        // Little-endian: least significant byte first.
        assert_eq!(m[offset::PRICE_USD_E18], 0x10);
        assert_eq!(m[offset::LIQUIDITY_USD_CENTS - 1], 0x01);
        assert_eq!(m[offset::LIQUIDITY_USD_CENTS], 0x18);
        assert_eq!(m[offset::POOL_COUNT], 3);
        assert_eq!(&m[offset::POOLS_HASH..offset::METHOD], &[0xab; 32]);
        assert_eq!((m[offset::METHOD], m[offset::FLAGS]), (1, 1));
        assert_eq!(
            &m[offset::WINDOW_SECS..offset::ISSUED_AT],
            &1_800u32.to_le_bytes()
        );
        assert_eq!(
            &m[offset::ISSUED_AT..offset::EXPIRES_AT],
            &(-2i64).to_le_bytes()
        );
        assert_eq!(&m[offset::EXPIRES_AT..], &178i64.to_le_bytes());
    }

    #[test]
    fn every_argument_changes_the_message() {
        let base = args();
        let encode = |a: &AttestationArgs| {
            encode_message(
                &[0; 32],
                &crate::ID,
                &Pubkey::default(),
                &Pubkey::default(),
                0,
                a,
            )
        };
        let reference = encode(&base);
        let variants: [fn(&mut AttestationArgs); 9] = [
            |a| a.price_usd_e18 += 1,
            |a| a.liquidity_usd_cents += 1,
            |a| a.pool_count += 1,
            |a| a.pools_hash[31] ^= 1,
            |a| a.method += 1,
            |a| a.flags ^= 2,
            |a| a.window_secs += 1,
            |a| a.issued_at += 1,
            |a| a.expires_at += 1,
        ];
        for change in variants {
            let mut a = base.clone();
            change(&mut a);
            assert_ne!(encode(&a), reference);
        }
    }

    const NOW: i64 = 1_000_000;

    /// Terms that pass every rule at `NOW`.
    fn valid() -> AttestationArgs {
        AttestationArgs {
            price_usd_e18: 1,
            liquidity_usd_cents: MIN_LIQUIDITY_USD_CENTS,
            pool_count: 2,
            pools_hash: [0; 32],
            method: METHOD_CANDLE_VWAP,
            flags: 0,
            window_secs: WINDOW_SECS,
            issued_at: NOW,
            expires_at: NOW + MAX_ATTESTATION_TTL_SECS,
        }
    }

    fn rejects(change: impl Fn(&mut AttestationArgs), expected: MidpointError) {
        let mut a = valid();
        change(&mut a);
        assert_eq!(check_terms(NOW, &a).unwrap_err(), expected.into());
    }

    #[test]
    fn check_terms_accepts_the_boundaries() {
        assert!(check_terms(NOW, &valid()).is_ok());
        let mut a = valid();
        a.pool_count = 1;
        a.flags = FLAG_SINGLE_POOL;
        assert!(check_terms(NOW, &a).is_ok());
        // Issued as long ago as the TTL allows, one second left.
        a.issued_at = NOW + 1 - MAX_ATTESTATION_TTL_SECS;
        a.expires_at = NOW + 1;
        assert!(check_terms(NOW, &a).is_ok());
        // Issued as far ahead as the skew allows, expiring at the latest
        // moment the remaining-life cap allows.
        a.issued_at = NOW + MAX_FUTURE_SKEW_SECS;
        a.expires_at = NOW + MAX_ATTESTATION_TTL_SECS;
        assert!(check_terms(NOW, &a).is_ok());
        // Method 2 is accepted like method 1.
        let mut b = valid();
        b.method = METHOD_CANDLE_VWAP_BOUND;
        assert!(check_terms(NOW, &b).is_ok());
    }

    #[test]
    fn check_terms_rejects_each_rule() {
        use MidpointError::*;
        rejects(
            |a| a.issued_at = NOW + MAX_FUTURE_SKEW_SECS + 1,
            AttestationFromFuture,
        );
        rejects(
            |a| a.issued_at = NOW - MAX_ATTESTATION_AGE_SECS - 1,
            AttestationTooOld,
        );
        rejects(|a| a.expires_at = NOW, AttestationExpired);
        rejects(
            |a| {
                a.issued_at = NOW + 20;
                a.expires_at = NOW + 10;
            },
            AttestationWindowInvalid,
        );
        rejects(
            |a| {
                a.issued_at = NOW + 20;
                a.expires_at = NOW + 20;
            },
            AttestationWindowInvalid,
        );
        rejects(
            |a| a.expires_at = NOW + MAX_ATTESTATION_TTL_SECS + 1,
            AttestationTtlTooLong,
        );
        // A signed lifetime within the TTL, but issued ahead of the clock so
        // that it would stay usable for longer than the TTL (audit S13).
        rejects(
            |a| {
                a.issued_at = NOW + MAX_FUTURE_SKEW_SECS;
                a.expires_at = a.issued_at + MAX_ATTESTATION_TTL_SECS;
            },
            AttestationTtlTooLong,
        );
        rejects(
            |a| {
                a.issued_at = NOW + 1;
                a.expires_at = NOW + MAX_ATTESTATION_TTL_SECS + 1;
            },
            AttestationTtlTooLong,
        );
        for method in [0, 3, u8::MAX] {
            rejects(|a| a.method = method, UnsupportedMethod);
        }
        rejects(|a| a.window_secs = 900, UnsupportedMethod);
        rejects(|a| a.pool_count = 0, UnsupportedMethod);
        rejects(|a| a.flags = 2, InvalidAttestationFlags);
        rejects(|a| a.flags = FLAG_SINGLE_POOL, InvalidAttestationFlags);
        rejects(|a| a.pool_count = 1, InvalidAttestationFlags);
        rejects(
            |a| a.liquidity_usd_cents = MIN_LIQUIDITY_USD_CENTS - 1,
            LiquidityTooLow,
        );
    }
}
