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
}

#[event]
pub struct DealCancelled {
    pub deal: Pubkey,
    pub seller: Pubkey,
    pub token_amount: u64,
}
