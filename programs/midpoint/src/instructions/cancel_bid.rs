//! `cancel_bid`: the buyer takes the escrowed USDC back.
//!
//! Allowed any time the bid is Open, including after expiry and while the
//! program is paused, so a buyer can always recover their USDC.

use anchor_lang::prelude::*;
use anchor_spl::token::Token;
use anchor_spl::token_interface::{self, CloseAccount, Mint, TokenAccount, TransferChecked};

use super::vault::vault_balance;
use crate::constants::{BID_SEED, BID_VAULT_SEED, CONFIG_SEED};
use crate::errors::MidpointError;
use crate::events::BidCancelled;
use crate::state::{Bid, Config, DealStatus};

#[derive(Accounts)]
pub struct CancelBid<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,

    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,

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

    #[account(address = config.usdc_mint @ MidpointError::InvalidUsdcMint)]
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
    require!(bid.status == DealStatus::Open, MidpointError::DealNotOpen);

    let buyer = bid.buyer;
    let bid_id = bid.bid_id.to_le_bytes();
    let seeds: &[&[u8]] = &[BID_SEED, buyer.as_ref(), &bid_id, &[bid.bump]];
    let signer = &[seeds];
    let bid_key = ctx.accounts.bid.key();
    // The whole balance, so USDC sent to the vault cannot block the close.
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
