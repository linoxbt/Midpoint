//! Account types. Layouts are a public contract: the web app and the
//! verification page decode them, so field order never changes within a
//! version. Size tests below pin the serialized lengths.

use anchor_lang::prelude::*;

/// Global configuration. PDA seeds: [b"config"].
///
/// The first five fields are the original (98-byte) layout; the rotation
/// fields after `bump` were appended, so a decoder of the old layout still
/// reads the prefix. `migrate_config` grows an old account in place.
#[account]
#[derive(InitSpace)]
pub struct Config {
    /// Can pause the program and schedule attester rotations. Cannot move funds.
    pub admin: Pubkey,
    /// Ed25519 key whose signatures `take` and `fill_bid` accept, until a
    /// scheduled rotation activates (see `active_attester`). Only ever
    /// compared against signed bytes; never an authority over any account.
    pub attester: Pubkey,
    /// MUST equal the cluster constant `USDC_MINT`.
    pub usdc_mint: Pubkey,
    pub paused: bool,
    pub bump: u8,
    /// Attester that takes over at `attester_activates_at`; the default
    /// (all-zero) key when no rotation is scheduled.
    pub pending_attester: Pubkey,
    /// Clock::unix_timestamp from which `pending_attester` is the active
    /// attester; 0 when no rotation is scheduled.
    pub attester_activates_at: i64,
    /// Key that may complete an admin handover with `accept_admin`; the
    /// default key when none is proposed.
    pub pending_admin: Pubkey,
}

/// Size of a Config account written before the rotation fields existed,
/// including the 8-byte discriminator.
pub const CONFIG_V1_LEN: usize = 8 + 32 * 3 + 1 + 1;

impl Config {
    /// The attester whose signatures settle trades at `now`: the scheduled
    /// one once its activation time has come, else the current one.
    pub fn active_attester(&self, now: i64) -> Pubkey {
        if self.has_pending_attester() && now >= self.attester_activates_at {
            self.pending_attester
        } else {
            self.attester
        }
    }

    pub fn has_pending_attester(&self) -> bool {
        self.pending_attester != Pubkey::default()
    }

    /// Makes a rotation whose time has come permanent: `attester` becomes the
    /// active key and the schedule is cleared. Does nothing otherwise.
    pub fn promote_attester(&mut self, now: i64) {
        if self.has_pending_attester() && now >= self.attester_activates_at {
            self.attester = self.pending_attester;
            self.clear_pending_attester();
        }
    }

    pub fn clear_pending_attester(&mut self) {
        self.pending_attester = Pubkey::default();
        self.attester_activates_at = 0;
    }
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
///
/// The serialized layout is variable: `allowed_buyer` is a Borsh
/// `Option<Pubkey>`, one tag byte plus 32 bytes only when `Some`, so every
/// field after it sits 32 bytes earlier when it is `None`. The account is
/// always allocated at the `Some` size (`INIT_SPACE`), with zero padding at
/// the end. Decoders must parse sequentially; fixed-offset `memcmp` filters
/// work only for fields before `allowed_buyer` (version, seller, deal_id).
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
/// the sides swapped, and like a deal it is never closed. Its layout is
/// variable in the same way: `allowed_seller` is an `Option<Pubkey>`.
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
        let v1 = 32 * 3 + 1 + 1;
        assert_eq!(v1, 98);
        assert_eq!(CONFIG_V1_LEN, DISCRIMINATOR_LEN + v1);
        // Appended: pending_attester, attester_activates_at, pending_admin.
        assert_eq!(Config::INIT_SPACE, v1 + 32 + 8 + 32);
        assert_eq!(Config::INIT_SPACE, 170);
    }

    fn config(pending: Pubkey, at: i64) -> Config {
        Config {
            admin: Pubkey::new_unique(),
            attester: Pubkey::new_from_array([1; 32]),
            usdc_mint: Pubkey::new_unique(),
            paused: false,
            bump: 255,
            pending_attester: pending,
            attester_activates_at: at,
            pending_admin: Pubkey::default(),
        }
    }

    #[test]
    fn active_attester_switches_at_the_activation_time() {
        let next = Pubkey::new_from_array([2; 32]);
        let c = config(next, 1_000);
        assert_eq!(c.active_attester(999), c.attester);
        assert_eq!(c.active_attester(1_000), next);
        assert_eq!(c.active_attester(i64::MAX), next);
        // Nothing scheduled: the current key, whatever the time.
        let idle = config(Pubkey::default(), 0);
        assert_eq!(idle.active_attester(i64::MAX), idle.attester);
    }

    #[test]
    fn promote_attester_only_after_the_activation_time() {
        let next = Pubkey::new_from_array([2; 32]);
        let mut c = config(next, 1_000);
        c.promote_attester(999);
        assert_eq!(
            (c.attester, c.pending_attester),
            (Pubkey::new_from_array([1; 32]), next)
        );
        c.promote_attester(1_000);
        assert_eq!(c.attester, next);
        assert_eq!(c.pending_attester, Pubkey::default());
        assert_eq!(c.attester_activates_at, 0);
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
        assert_eq!(DISCRIMINATOR_LEN + Config::INIT_SPACE, 178);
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
