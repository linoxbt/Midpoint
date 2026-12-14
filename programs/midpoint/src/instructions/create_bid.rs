//! `create_bid`: the buyer escrows USDC to buy a token at a discount.
//!
//! The reverse of `create_deal`. The buyer names the token, the amount they
//! want, the discount to the attested price, and the most they will pay;
//! that maximum is escrowed in a USDC vault owned by the bid PDA. A seller
//! fills it with `fill_bid`; anything not paid out goes back to the buyer.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount as SplTokenAccount};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TransferChecked};

use crate::constants::{
    BID_SEED, BID_VAULT_SEED, BID_VERSION, CONFIG_SEED, MAX_DEAL_DURATION_SECS, MAX_DISCOUNT_BPS,
};
use crate::errors::MidpointError;
use crate::events::BidCreated;
use crate::state::{Bid, Config, DealStatus};
use crate::token_rules::check_mint;

#[derive(Accounts)]
#[instruction(bid_id: u64)]
pub struct CreateBid<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,

    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,

    #[account(
        init,
        payer = buyer,
        space = 8 + Bid::INIT_SPACE,
        seeds = [BID_SEED, buyer.key().as_ref(), &bid_id.to_le_bytes()],
        bump,
    )]
    pub bid: Box<Account<'info, Bid>>,

    /// CHECK: validated by `token_rules::check_mint` in the handler. The bid
    /// never holds this token; the rules keep sellers from filling with a
    /// token someone else can freeze, mint or tax.
    pub token_mint: UncheckedAccount<'info>,

    #[account(address = config.usdc_mint @ MidpointError::InvalidUsdcMint)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,

    /// USDC escrow, owned by the bid PDA. Anchor's `init` also handles an
    /// address someone pre-funded with lamports.
    #[account(
        init,
        payer = buyer,
        seeds = [BID_VAULT_SEED, bid.key().as_ref()],
        bump,
        token::mint = usdc_mint,
        token::authority = bid,
        token::token_program = usdc_token_program,
    )]
    pub vault: Box<Account<'info, SplTokenAccount>>,

    #[account(
        mut,
        token::mint = usdc_mint,
        token::authority = buyer,
        token::token_program = usdc_token_program,
    )]
    pub buyer_usdc: Box<InterfaceAccount<'info, TokenAccount>>,

    /// USDC lives under classic SPL Token on every cluster.
    pub usdc_token_program: Program<'info, Token>,

    pub system_program: Program<'info, System>,
}

#[allow(clippy::too_many_arguments)]
pub fn handle_create_bid(
    ctx: Context<CreateBid>,
    bid_id: u64,
    token_amount: u64,
    max_payment_usdc: u64,
    discount_bps: u16,
    expires_at: i64,
    allowed_seller: Option<Pubkey>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let config = &ctx.accounts.config;

    // The same checks as `create_deal`, in the same order.
    require!(!config.paused, MidpointError::Paused);
    require!(
        token_amount > 0 && max_payment_usdc > 0,
        MidpointError::InvalidAmount
    );
    require!(
        discount_bps <= MAX_DISCOUNT_BPS,
        MidpointError::DiscountTooHigh
    );
    let latest_expiry = now
        .checked_add(MAX_DEAL_DURATION_SECS)
        .ok_or(MidpointError::InvalidExpiry)?;
    require!(
        now < expires_at && expires_at <= latest_expiry,
        MidpointError::InvalidExpiry
    );
    if let Some(seller) = allowed_seller {
        require_keys_neq!(seller, Pubkey::default(), MidpointError::ZeroAddress);
    }
    require_keys_neq!(
        ctx.accounts.token_mint.key(),
        config.usdc_mint,
        MidpointError::MintIsUsdc
    );
    let facts = check_mint(&ctx.accounts.token_mint.to_account_info())?;

    let decimals = ctx.accounts.usdc_mint.decimals;
    token_interface::transfer_checked(
        CpiContext::new(
            ctx.accounts.usdc_token_program.key(),
            TransferChecked {
                from: ctx.accounts.buyer_usdc.to_account_info(),
                mint: ctx.accounts.usdc_mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.buyer.to_account_info(),
            },
        ),
        max_payment_usdc,
        decimals,
    )?;

    // The vault must hold exactly what the buyer escrowed.
    ctx.accounts.vault.reload()?;
    require!(
        ctx.accounts.vault.amount == max_payment_usdc,
        MidpointError::VaultAmountMismatch
    );

    let bid_key = ctx.accounts.bid.key();
    let bid = &mut ctx.accounts.bid;
    bid.version = BID_VERSION;
    bid.buyer = ctx.accounts.buyer.key();
    bid.bid_id = bid_id;
    bid.allowed_seller = allowed_seller;
    bid.token_mint = ctx.accounts.token_mint.key();
    bid.token_program = facts.token_program;
    bid.token_decimals = facts.decimals;
    bid.token_amount = token_amount;
    bid.max_payment_usdc = max_payment_usdc;
    bid.discount_bps = discount_bps;
    bid.created_at = now;
    bid.expires_at = expires_at;
    bid.status = DealStatus::Open;
    bid.seller = Pubkey::default();
    bid.payment_usdc = 0;
    bid.price_usd_e18 = 0;
    bid.attestation_digest = [0; 32];
    bid.settled_at = 0;
    bid.bump = ctx.bumps.bid;
    bid.vault_bump = ctx.bumps.vault;

    emit!(BidCreated {
        bid: bid_key,
        buyer: bid.buyer,
        mint: bid.token_mint,
        token_amount,
        max_payment_usdc,
        discount_bps,
        expires_at,
    });
    Ok(())
}
