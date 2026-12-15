//! Events emitted by the program. Indexers and the verification page read
//! them from transaction logs.
//!
//! These are log-based events (`emit!`, a base64 "Program data:" log line).
//! Logs are not authenticated: any program invoked in the same transaction,
//! or one that invokes Midpoint through CPI, can write a log line that
//! decodes as one of these events. An indexer must only trust an event that
//! sits inside a Midpoint invocation's own log frame, and should treat the
//! accounts (Deal, Bid, Config) as the source of truth. If indexers come to
//! rely on events alone, switch to `emit_cpi!` (a self-CPI carrying the
//! event in instruction data, signed by the program's event-authority PDA),
//! which cannot be spoofed by another program.

use anchor_lang::prelude::*;

#[event]
pub struct DealCreated {
    pub deal: Pubkey,
    pub seller: Pubkey,
    pub mint: Pubkey,
    pub token_amount: u64,
    pub min_proceeds_usdc: u64,
    pub discount_bps: u16,
    pub expires_at: i64,
}

#[event]
pub struct DealSettled {
    pub deal: Pubkey,
    pub buyer: Pubkey,
    pub payment_usdc: u64,
    pub price_usd_e18: u128,
    pub attestation_digest: [u8; 32],
    /// Token base units delivered: the vault's whole balance, at least the
    /// deal's `token_amount` (anything sent to the vault goes to the buyer).
    pub tokens_delivered: u64,
    /// Appended after the original fields, so older decoders still read them.
    pub seller: Pubkey,
}

#[event]
pub struct DealCancelled {
    pub deal: Pubkey,
    pub seller: Pubkey,
    /// Token base units returned: the vault's whole balance.
    pub token_amount: u64,
}

/// Emitted by every config instruction with the resulting state, so
/// attester rotations, admin handovers and pauses are publicly auditable.
#[event]
pub struct ConfigUpdated {
    pub admin: Pubkey,
    /// The stored attester (the active one unless a rotation has matured
    /// without a later config instruction promoting it).
    pub attester: Pubkey,
    pub paused: bool,
    // Appended with scheduled rotation and two-step handover.
    pub pending_attester: Pubkey,
    pub attester_activates_at: i64,
    pub pending_admin: Pubkey,
}

/// Emitted when `set_config` schedules a new attester. Until
/// `activates_at` the current attester stays active; monitors should alert
/// on this event, since a stolen admin key would show up here first.
#[event]
pub struct AttesterRotationScheduled {
    pub attester: Pubkey,
    pub pending_attester: Pubkey,
    pub activates_at: i64,
}

#[event]
pub struct BidCreated {
    pub bid: Pubkey,
    pub buyer: Pubkey,
    pub mint: Pubkey,
    pub token_amount: u64,
    pub max_payment_usdc: u64,
    pub discount_bps: u16,
    pub expires_at: i64,
}

#[event]
pub struct BidFilled {
    pub bid: Pubkey,
    pub seller: Pubkey,
    pub payment_usdc: u64,
    pub price_usd_e18: u128,
    pub attestation_digest: [u8; 32],
    /// USDC base units returned to the buyer: the vault's balance minus the payment.
    pub refund_usdc: u64,
    // Appended after the original fields, so older decoders still read them.
    pub buyer: Pubkey,
    pub token_mint: Pubkey,
    /// Token base units delivered to the buyer: exactly the bid's `token_amount`.
    pub tokens_delivered: u64,
}

#[event]
pub struct BidCancelled {
    pub bid: Pubkey,
    pub buyer: Pubkey,
    /// USDC base units returned: the vault's whole balance.
    pub refund_usdc: u64,
}
