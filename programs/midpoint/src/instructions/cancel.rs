//! `cancel`: the seller takes the escrowed tokens back.
//!
//! Allowed any time the deal is Open, including after expiry and while the
//! program is paused, so a seller can always recover their tokens.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked,
};

use super::vault::vault_balance;
use crate::constants::{DEAL_SEED, VAULT_SEED};
use crate::errors::MidpointError;
use crate::events::DealCancelled;
use crate::state::{Deal, DealStatus};

#[derive(Accounts)]
pub struct Cancel<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,

    #[account(
        mut,
        seeds = [DEAL_SEED, deal.seller.as_ref(), &deal.deal_id.to_le_bytes()],
        bump = deal.bump,
        has_one = seller,
        has_one = token_mint,
    )]
    pub deal: Box<Account<'info, Deal>>,

    pub token_mint: Box<InterfaceAccount<'info, Mint>>,

    /// CHECK: the deal's vault PDA (seeds). Read in the handler by
    /// `vault_balance`, after the status check: a settled or cancelled deal's
    /// vault is closed, and replays must fail with `DealNotOpen`.
    #[account(mut, seeds = [VAULT_SEED, deal.key().as_ref()], bump = deal.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    #[account(
        mut,
        token::mint = token_mint,
        token::authority = seller,
        token::token_program = token_program,
    )]
    pub seller_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(address = deal.token_program @ MidpointError::UnsupportedTokenProgram)]
    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handle_cancel(ctx: Context<Cancel>) -> Result<()> {
    let deal = &ctx.accounts.deal;
    require!(deal.status == DealStatus::Open, MidpointError::DealNotOpen);

    let seller = deal.seller;
    let deal_id = deal.deal_id.to_le_bytes();
    let seeds: &[&[u8]] = &[DEAL_SEED, seller.as_ref(), &deal_id, &[deal.bump]];
    let signer = &[seeds];
    // The whole balance, so tokens sent to the vault cannot block the close.
    let returned = vault_balance(
        &ctx.accounts.vault,
        &deal.token_program,
        &deal.token_mint,
        &ctx.accounts.deal.key(),
    )?;

    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.token_mint.to_account_info(),
                to: ctx.accounts.seller_token_account.to_account_info(),
                authority: ctx.accounts.deal.to_account_info(),
            },
            signer,
        ),
        returned,
        ctx.accounts.token_mint.decimals,
    )?;
    token_interface::close_account(CpiContext::new_with_signer(
        ctx.accounts.token_program.key(),
        CloseAccount {
            account: ctx.accounts.vault.to_account_info(),
            destination: ctx.accounts.seller.to_account_info(),
            authority: ctx.accounts.deal.to_account_info(),
        },
        signer,
    ))?;

    let deal_key = ctx.accounts.deal.key();
    ctx.accounts.deal.status = DealStatus::Cancelled;
    emit!(DealCancelled {
        deal: deal_key,
        seller,
        token_amount: returned
    });
    Ok(())
}
