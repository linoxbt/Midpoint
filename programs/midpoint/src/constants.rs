//! On-chain limits and per-cluster constants.
//!
//! Mirrored in packages/core/src/onchain.ts and packages/core/src/clusters.ts;
//! packages/core/test/onchain-mirror.test.ts fails if the two drift apart.

use anchor_lang::prelude::*;

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/// Maximum lifetime of an attestation (expires_at - issued_at), in seconds.
pub const MAX_ATTESTATION_TTL_SECS: i64 = 60;
/// How far issued_at may sit ahead of the on-chain clock, in seconds.
pub const MAX_FUTURE_SKEW_SECS: i64 = 30;
/// How far issued_at may sit behind the on-chain clock, in seconds. Bounds
/// how long a signed price can be held as a free option, whatever its TTL.
pub const MAX_ATTESTATION_AGE_SECS: i64 = 60;
/// Smallest combined liquidity an attestation may report, in US cents
/// ($50,000; the signer's MIN_TOTAL_LIQUIDITY_USD in packages/core/src/config.ts).
pub const MIN_LIQUIDITY_USD_CENTS: u64 = 5_000_000;
/// Delay between `set_config` naming a new attester and that key becoming
/// the one `take` and `fill_bid` accept, in seconds (1 hour, every cluster).
pub const ATTESTER_ROTATION_DELAY_SECS: i64 = 3_600;
/// Maximum seller discount to the reference price, in basis points.
pub const MAX_DISCOUNT_BPS: u16 = 5_000;
/// Maximum lifetime of a deal, in seconds (7 days).
pub const MAX_DEAL_DURATION_SECS: i64 = 7 * 24 * 60 * 60;
/// Maximum decimals of the token being sold.
pub const MAX_TOKEN_DECIMALS: u8 = 12;
/// USDC decimals on every cluster.
pub const USDC_DECIMALS: u8 = 6;
/// Estimate window the attestation must declare, in seconds.
pub const WINDOW_SECS: u32 = 1_800;
/// Attestation method 1: volume-weighted candle estimate, 30 x 1-minute.
pub const METHOD_CANDLE_ESTIMATE: u8 = 1;
/// Attestation message layout version.
pub const MESSAGE_VERSION: u8 = 1;
/// Length of the signed attestation message, in bytes.
pub const MESSAGE_LEN: usize = 232;
/// Upper bound for price_usd_e18 (10^30).
pub const MAX_PRICE_E18: u128 = 1_000_000_000_000_000_000_000_000_000_000;
/// Basis-point denominator.
pub const BPS_DENOMINATOR: u32 = 10_000;
/// Deal account layout version.
pub const DEAL_VERSION: u8 = 1;

/// Bid account layout version.
pub const BID_VERSION: u8 = 1;

/// Domain tag at offset 0 of every attestation message.
pub const DOMAIN_TAG: [u8; 16] = *b"MIDPOINT_ATTEST\0";

// ---------------------------------------------------------------------------
// PDA seeds
// ---------------------------------------------------------------------------

pub const CONFIG_SEED: &[u8] = b"config";
pub const DEAL_SEED: &[u8] = b"deal";
pub const VAULT_SEED: &[u8] = b"vault";
pub const BID_SEED: &[u8] = b"bid";
pub const BID_VAULT_SEED: &[u8] = b"bid_vault";

// ---------------------------------------------------------------------------
// Cluster constants: exactly one of the mainnet, devnet and localnet features
// is enabled (enforced in lib.rs).
// ---------------------------------------------------------------------------

#[cfg(feature = "mainnet")]
mod cluster {
    use super::*;
    /// Genesis hash of mainnet-beta.
    pub const GENESIS_HASH: [u8; 32] =
        pubkey!("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d").to_bytes();
    /// Circle USDC on mainnet-beta.
    pub const USDC_MINT: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
}

#[cfg(feature = "devnet")]
mod cluster {
    use super::*;
    /// Genesis hash of devnet.
    pub const GENESIS_HASH: [u8; 32] =
        pubkey!("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG").to_bytes();
    /// Circle USDC on devnet.
    pub const USDC_MINT: Pubkey = pubkey!("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
}

#[cfg(feature = "localnet")]
mod cluster {
    use super::*;
    /// Fixed test value for localnet and LiteSVM (base58 6ChC3B7mGARZhW7Rt8EkzX1vTGcRk4Hd99cr8hPZLBpS).
    pub const GENESIS_HASH: [u8; 32] = *b"MIDPOINT_LOCALNET_GENESIS_HASH__";
    /// Address the test harness creates a 6-decimal USDC mint at.
    pub const USDC_MINT: Pubkey = pubkey!("USDCLoca1netMint111111111111111111111111111");
}

pub use cluster::{GENESIS_HASH, USDC_MINT};

// Invariants between limits, checked at compile time so a bad edit fails the build.
const _: () = assert!(MAX_FUTURE_SKEW_SECS > 0);
const _: () = assert!(MAX_ATTESTATION_TTL_SECS > MAX_FUTURE_SKEW_SECS);
const _: () = assert!(MAX_ATTESTATION_AGE_SECS > 0);
const _: () = assert!(MAX_ATTESTATION_TTL_SECS <= MAX_ATTESTATION_AGE_SECS + MAX_FUTURE_SKEW_SECS);
const _: () = assert!(ATTESTER_ROTATION_DELAY_SECS > MAX_ATTESTATION_TTL_SECS);
const _: () = assert!(MAX_DISCOUNT_BPS as u32 <= BPS_DENOMINATOR);
const _: () = assert!(MESSAGE_LEN == 232);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domain_tag_is_name_plus_one_zero_byte() {
        assert_eq!(&DOMAIN_TAG[..15], b"MIDPOINT_ATTEST");
        assert_eq!(DOMAIN_TAG[15], 0);
    }

    #[test]
    fn max_price_is_ten_to_the_thirty() {
        assert_eq!(MAX_PRICE_E18, 10u128.pow(30));
    }

    #[test]
    fn deal_duration_is_seven_days() {
        assert_eq!(MAX_DEAL_DURATION_SECS, 604_800);
    }

    #[test]
    fn genesis_hash_is_not_zero() {
        assert_ne!(GENESIS_HASH, [0u8; 32]);
    }

    #[cfg(feature = "localnet")]
    #[test]
    fn localnet_genesis_hash_matches_published_base58() {
        let encoded = Pubkey::new_from_array(GENESIS_HASH).to_string();
        assert_eq!(encoded, "6ChC3B7mGARZhW7Rt8EkzX1vTGcRk4Hd99cr8hPZLBpS");
    }
}
