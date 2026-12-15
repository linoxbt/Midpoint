//! `cancel_bid`: the buyer takes the escrowed USDC back.
//!
//! Allowed any time the bid is Open, including after expiry and while the
//! program is paused, so a buyer can always recover their USDC.
//!
//! It deliberately does not load the Config: a refund must not depend on the
//! Config deserializing (for example after an upgrade that changed its
//! layout, before `migrate_config` has run). The USDC mint is pinned instead
//! by the cluster constant `USDC_MINT` (which `initialize_config` requires the
//! Config's mint to equal) and by the vault itself: `vault_balance` checks the
//! vault, the PDA `create_bid` made for this mint, holds exactly that mint.

use anchor_lang::prelude::*;
use anchor_spl::token::Token;
use anchor_spl::token_interface::{self, CloseAccount, Mint, TokenAccount, TransferChecked};

use super::vault::vault_balance;
use crate::constants::{BID_SEED, BID_VAULT_SEED, USDC_MINT};
use crate::errors::MidpointError;
use crate::events::BidCancelled;
use crate::state::{Bid, DealStatus};

#[derive(Accounts)]
pub struct CancelBid<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,

    #[account(
        mut,
        seeds = [BID_SEED, bid.buyer.as_ref(), &bid.bid_id.to_le_bytes()],
        bump = bid.bump,
        has_one = buyer,
    )]
    pub bid: Box<Account<'info, Bid>>,

    /// CHECK: the bid's USDC vault PDA (seeds). Read in the handler by
    /// `vault_balance`, after the status check.
    #[account(mut, seeds = [BID_VAULT_SEED, bid.key().as_ref()], bump = bid.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    /// The cluster's USDC mint. The handler also checks it is the vault's mint.
    /// (A `constraint`, not `address`, so the IDL does not carry the localnet
    /// address it is built with.)
    #[account(constraint = usdc_mint.key() == USDC_MINT @ MidpointError::InvalidUsdcMint)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        token::mint = usdc_mint,
        token::authority = buyer,
        token::token_program = usdc_token_program,
    )]
    pub buyer_usdc: Box<InterfaceAccount<'info, TokenAccount>>,

    pub usdc_token_program: Program<'info, Token>,
}

pub fn handle_cancel_bid(ctx: Context<CancelBid>) -> Result<()> {
    let bid = &ctx.accounts.bid;
    require!(bid.status == DealStatus::Open, MidpointError::BidNotOpen);

    let buyer = bid.buyer;
    let bid_id = bid.bid_id.to_le_bytes();
    let seeds: &[&[u8]] = &[BID_SEED, buyer.as_ref(), &bid_id, &[bid.bump]];
    let signer = &[seeds];
    let bid_key = ctx.accounts.bid.key();
    // The whole balance, so USDC sent to the vault cannot block the close.
    // Also checks the vault is owned by the USDC token program, holds
    // `usdc_mint` and belongs to the bid PDA.
    let returned = vault_balance(
        &ctx.accounts.vault,
        &ctx.accounts.usdc_token_program.key(),
        &ctx.accounts.usdc_mint.key(),
        &bid_key,
    )?;

    if returned > 0 {
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.usdc_token_program.key(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.buyer_usdc.to_account_info(),
                    authority: ctx.accounts.bid.to_account_info(),
                },
                signer,
            ),
            returned,
            ctx.accounts.usdc_mint.decimals,
        )?;
    }
    token_interface::close_account(CpiContext::new_with_signer(
        ctx.accounts.usdc_token_program.key(),
        CloseAccount {
            account: ctx.accounts.vault.to_account_info(),
            destination: ctx.accounts.buyer.to_account_info(),
            authority: ctx.accounts.bid.to_account_info(),
        },
        signer,
    ))?;

    ctx.accounts.bid.status = DealStatus::Cancelled;
    emit!(BidCancelled {
        bid: bid_key,
        buyer,
        refund_usdc: returned,
    });
    Ok(())
}
