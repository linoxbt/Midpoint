//! Events emitted by the program. Indexers and the verification page read
//! them from transaction logs.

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
}

#[event]
pub struct DealCancelled {
    pub deal: Pubkey,
    pub seller: Pubkey,
    /// Token base units returned: the vault's whole balance.
    pub token_amount: u64,
}

/// Emitted by `initialize_config` and `set_config` with the resulting state,
/// so attester rotations and pauses are publicly auditable.
#[event]
pub struct ConfigUpdated {
    pub admin: Pubkey,
    pub attester: Pubkey,
    pub paused: bool,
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
}

#[event]
pub struct BidCancelled {
    pub bid: Pubkey,
    pub buyer: Pubkey,
    /// USDC base units returned: the vault's whole balance.
    pub refund_usdc: u64,
}
