//! Account types. Layouts are a public contract: the web app and the
//! verification page decode them, so field order never changes within a
//! version. Size tests below pin the serialized lengths.

use anchor_lang::prelude::*;

/// Global configuration. PDA seeds: [b"config"].
#[account]
#[derive(InitSpace)]
pub struct Config {
    /// Can pause the program and rotate the attester. Cannot move funds.
    pub admin: Pubkey,
    /// Ed25519 key whose signatures `take` and `fill_bid` accept. Only ever compared
    /// against signed bytes; never an authority over any account.
    pub attester: Pubkey,
    /// MUST equal the cluster constant `USDC_MINT`.
    pub usdc_mint: Pubkey,
    pub paused: bool,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum DealStatus {
    Open,
    Settled,
    Cancelled,
}

/// One OTC deal. PDA seeds: [b"deal", seller, deal_id.to_le_bytes()].
/// Never closed, so a deal ID cannot be reused and every settlement stays
/// publicly inspectable.
#[account]
#[derive(InitSpace)]
pub struct Deal {
    /// Layout version, `DEAL_VERSION`.
    pub version: u8,
    pub seller: Pubkey,
    pub deal_id: u64,
    /// None = anyone may take.
    pub allowed_buyer: Option<Pubkey>,
    pub token_mint: Pubkey,
    /// SPL Token or Token-2022 program that owns `token_mint`.
    pub token_program: Pubkey,
    pub token_decimals: u8,
    /// Base units escrowed in the vault.
    pub token_amount: u64,
    /// Total USDC base units the seller accepts at minimum.
    pub min_proceeds_usdc: u64,
    /// Discount applied to the reference price, in basis points.
    pub discount_bps: u16,
    /// Clock::unix_timestamp at creation. Bound into every attestation.
    pub created_at: i64,
    pub expires_at: i64,
    pub status: DealStatus,
    // Settlement record: zero until Settled.
    pub buyer: Pubkey,
    pub payment_usdc: u64,
    pub price_usd_e18: u128,
    /// sha256 of the 232-byte attestation message.
    pub attestation_digest: [u8; 32],
    pub settled_at: i64,
    pub bump: u8,
    pub vault_bump: u8,
}

/// A buy order: the buyer escrows USDC for `token_amount` of a token at a
/// discount to the attested price, and any seller (or the named one) fills
/// it. PDA seeds: [b"bid", buyer, bid_id.to_le_bytes()]. Mirrors `Deal` with
/// the sides swapped, and like a deal it is never closed.
#[account]
#[derive(InitSpace)]
pub struct Bid {
    /// Layout version, `BID_VERSION`.
    pub version: u8,
    pub buyer: Pubkey,
    pub bid_id: u64,
    /// None = any seller may fill.
    pub allowed_seller: Option<Pubkey>,
    pub token_mint: Pubkey,
    /// SPL Token or Token-2022 program that owns `token_mint`.
    pub token_program: Pubkey,
    pub token_decimals: u8,
    /// Token base units wanted; a fill delivers exactly this many.
    pub token_amount: u64,
    /// USDC base units escrowed: the most the buyer will pay.
    pub max_payment_usdc: u64,
    /// Discount to the reference price the buyer asks for, in basis points.
    pub discount_bps: u16,
    /// Clock::unix_timestamp at creation. Bound into every attestation.
    pub created_at: i64,
    pub expires_at: i64,
    pub status: DealStatus,
    // Settlement record: zero until Settled.
    pub seller: Pubkey,
    pub payment_usdc: u64,
    pub price_usd_e18: u128,
    /// sha256 of the 232-byte attestation message.
    pub attestation_digest: [u8; 32],
    pub settled_at: i64,
    pub bump: u8,
    pub vault_bump: u8,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Anchor prefixes every account with an 8-byte discriminator.
    const DISCRIMINATOR_LEN: usize = 8;

    #[test]
    fn config_layout_size_is_pinned() {
        assert_eq!(Config::INIT_SPACE, 32 * 3 + 1 + 1);
        assert_eq!(Config::INIT_SPACE, 98);
    }

    #[test]
    fn deal_layout_size_is_pinned() {
        let expected = 1 // version
            + 32 // seller
            + 8 // deal_id
            + (1 + 32) // allowed_buyer
            + 32 // token_mint
            + 32 // token_program
            + 1 // token_decimals
            + 8 // token_amount
            + 8 // min_proceeds_usdc
            + 2 // discount_bps
            + 8 // created_at
            + 8 // expires_at
            + 1 // status
            + 32 // buyer
            + 8 // payment_usdc
            + 16 // price_usd_e18
            + 32 // attestation_digest
            + 8 // settled_at
            + 1 // bump
            + 1; // vault_bump
        assert_eq!(Deal::INIT_SPACE, expected);
        assert_eq!(Deal::INIT_SPACE, 272);
    }

    #[test]
    fn bid_layout_matches_deal_size() {
        // Same fields as Deal with the sides swapped: one decoder shape.
        assert_eq!(Bid::INIT_SPACE, 272);
    }

    #[test]
    fn deal_rent_size_includes_discriminator() {
        assert_eq!(DISCRIMINATOR_LEN + Deal::INIT_SPACE, 280);
        assert_eq!(DISCRIMINATOR_LEN + Config::INIT_SPACE, 106);
    }

    #[test]
    fn status_serializes_as_one_byte_in_declared_order() {
        for (status, byte) in [
            (DealStatus::Open, 0u8),
            (DealStatus::Settled, 1),
            (DealStatus::Cancelled, 2),
        ] {
            let mut buf = Vec::new();
            status.serialize(&mut buf).unwrap();
            assert_eq!(buf, vec![byte]);
        }
    }
}
