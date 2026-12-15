//! Midpoint: settle a large OTC trade in a thin Solana token at a signed,
//! manipulation-checked reference price, in one atomic transaction.
//!
//! The seller escrows tokens and sets a minimum USDC proceeds. The buyer
//! takes the deal with a maximum USDC payment. A price signer (the attester)
//! signs a reference price built from CoinGecko pool data; `take` verifies
//! that Ed25519 signature and swaps atomically only if both limits hold.
//!
//! The reverse direction is a bid: the buyer escrows USDC for an amount of a
//! token at a discount, and a seller fills it at an attested price with
//! `fill_bid`, under the same signature and timing rules as `take`.
//!
//! Build features: exactly one of `mainnet`, `devnet`, `localnet` (there is
//! no default: a build that names none fails), plus optional `token2022`.

pub mod attestation;
pub mod constants;
pub mod ed25519;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod state;
pub mod token_rules;

use anchor_lang::prelude::*;

pub use attestation::AttestationArgs;
pub use constants::*;
pub use errors::*;
pub use events::*;
pub use instructions::*;
pub use state::*;

#[cfg(not(any(feature = "mainnet", feature = "devnet", feature = "localnet")))]
compile_error!(
    "enable exactly one cluster feature: --features localnet (tests), \
     --features devnet or --features mainnet"
);

#[cfg(any(
    all(feature = "mainnet", feature = "devnet"),
    all(feature = "mainnet", feature = "localnet"),
    all(feature = "devnet", feature = "localnet"),
))]
compile_error!("cluster features mainnet, devnet and localnet are mutually exclusive");

declare_id!("8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC");

#[program]
pub mod midpoint {
    use super::*;

    /// One time, by the program's upgrade authority, who becomes the admin.
    pub fn initialize_config(
        ctx: Context<InitializeConfig>,
        attester: Pubkey,
        usdc_mint: Pubkey,
    ) -> Result<()> {
        instructions::handle_initialize_config(ctx, attester, usdc_mint)
    }

    /// Admin only: schedule an attester rotation (active after
    /// `ATTESTER_ROTATION_DELAY_SECS`), pause or unpause at once, propose a
    /// new admin (who must `accept_admin`).
    pub fn set_config(
        ctx: Context<SetConfig>,
        attester: Option<Pubkey>,
        paused: Option<bool>,
        admin: Option<Pubkey>,
    ) -> Result<()> {
        instructions::handle_set_config(ctx, attester, paused, admin)
    }

    /// The admin proposed by `set_config` takes over.
    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        instructions::handle_accept_admin(ctx)
    }

    /// Admin only: grows a Config written by an earlier version to the
    /// current layout. Idempotent.
    pub fn migrate_config(ctx: Context<MigrateConfig>) -> Result<()> {
        instructions::handle_migrate_config(ctx)
    }

    /// Upgrade authority only: replace a lost attester key at once and
    /// cancel any scheduled rotation (the admin cannot do this).
    pub fn recover_attester(ctx: Context<RecoverAttester>, attester: Pubkey) -> Result<()> {
        instructions::handle_recover_attester(ctx, attester)
    }

    /// The seller escrows `token_amount` and sets a minimum USDC price.
    #[allow(clippy::too_many_arguments)]
    pub fn create_deal(
        ctx: Context<CreateDeal>,
        deal_id: u64,
        token_amount: u64,
        min_proceeds_usdc: u64,
        discount_bps: u16,
        expires_at: i64,
        allowed_buyer: Option<Pubkey>,
    ) -> Result<()> {
        instructions::handle_create_deal(
            ctx,
            deal_id,
            token_amount,
            min_proceeds_usdc,
            discount_bps,
            expires_at,
            allowed_buyer,
        )
    }

    /// The buyer settles at the attested price, paying at most `max_payment_usdc`.
    pub fn take(ctx: Context<Take>, max_payment_usdc: u64, args: AttestationArgs) -> Result<()> {
        instructions::handle_take(ctx, max_payment_usdc, args)
    }

    /// The seller recovers the escrowed tokens. Allowed while paused and after expiry.
    pub fn cancel(ctx: Context<Cancel>) -> Result<()> {
        instructions::handle_cancel(ctx)
    }

    /// The buyer escrows `max_payment_usdc` to buy `token_amount` at a discount.
    #[allow(clippy::too_many_arguments)]
    pub fn create_bid(
        ctx: Context<CreateBid>,
        bid_id: u64,
        token_amount: u64,
        max_payment_usdc: u64,
        discount_bps: u16,
        expires_at: i64,
        allowed_seller: Option<Pubkey>,
    ) -> Result<()> {
        instructions::handle_create_bid(
            ctx,
            bid_id,
            token_amount,
            max_payment_usdc,
            discount_bps,
            expires_at,
            allowed_seller,
        )
    }

    /// A seller fills the bid at the attested price, receiving at least `min_proceeds_usdc`.
    pub fn fill_bid(
        ctx: Context<FillBid>,
        min_proceeds_usdc: u64,
        args: AttestationArgs,
    ) -> Result<()> {
        instructions::handle_fill_bid(ctx, min_proceeds_usdc, args)
    }

    /// The buyer recovers the escrowed USDC. Allowed while paused and after expiry.
    pub fn cancel_bid(ctx: Context<CancelBid>) -> Result<()> {
        instructions::handle_cancel_bid(ctx)
    }
}
