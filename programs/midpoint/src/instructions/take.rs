//! `take`: the buyer settles a deal at the attested reference price.
//!
//! Order of operations (all must pass, or the whole transaction reverts):
//! 1. not paused; deal Open; deal not expired
//! 2. the named buyer, if any, is the signer
//! 3. the Ed25519 instruction before `take` signs exactly the rebuilt message
//! 4. attestation timing, method, window and pool count
//! 5. payment > 0, >= seller minimum, <= buyer maximum
//! 6. USDC: buyer to seller
//! 7. tokens: vault to buyer (the vault's whole balance)
//! 8. close the vault to the seller
//! 9. record the settlement and emit `DealSettled`

use anchor_lang::prelude::*;
use anchor_spl::token::Token;
use anchor_spl::token_interface::{
    self, CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked,
};

use super::vault::vault_balance;
use crate::attestation::{build_message, message_digest, AttestationArgs};
use crate::constants::{
    CONFIG_SEED, DEAL_SEED, MAX_ATTESTATION_TTL_SECS, MAX_FUTURE_SKEW_SECS, METHOD_CANDLE_ESTIMATE,
    VAULT_SEED, WINDOW_SECS,
};
use crate::ed25519::verify_attestation_ix;
use crate::errors::MidpointError;
use crate::events::DealSettled;
use crate::math::payment_usdc;
use crate::state::{Config, Deal, DealStatus};

#[derive(Accounts)]
pub struct Take<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,

    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,

    #[account(
        mut,
        seeds = [DEAL_SEED, deal.seller.as_ref(), &deal.deal_id.to_le_bytes()],
        bump = deal.bump,
        has_one = seller,
        has_one = token_mint,
    )]
    pub deal: Box<Account<'info, Deal>>,

    /// CHECK: must be `deal.seller` (has_one). Receives the vault's rent.
    #[account(mut)]
    pub seller: UncheckedAccount<'info>,

    pub token_mint: Box<InterfaceAccount<'info, Mint>>,

    /// CHECK: the deal's vault PDA (seeds). Read in the handler by
    /// `vault_balance`, after the status check: a settled or cancelled deal's
    /// vault is closed, and replays must fail with `DealNotOpen`.
    #[account(mut, seeds = [VAULT_SEED, deal.key().as_ref()], bump = deal.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    #[account(
        mut,
        token::mint = token_mint,
        token::authority = buyer,
        token::token_program = token_program,
    )]
    pub buyer_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(address = config.usdc_mint @ MidpointError::InvalidUsdcMint)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        token::mint = usdc_mint,
        token::authority = buyer,
        token::token_program = usdc_token_program,
    )]
    pub buyer_usdc: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = usdc_mint,
        token::authority = seller,
        token::token_program = usdc_token_program,
    )]
    pub seller_usdc: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(address = deal.token_program @ MidpointError::UnsupportedTokenProgram)]
    pub token_program: Interface<'info, TokenInterface>,

    /// USDC lives under classic SPL Token on every cluster.
    pub usdc_token_program: Program<'info, Token>,

    /// CHECK: address-constrained to the Instructions sysvar.
    #[account(address = solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
}

pub fn handle_take(ctx: Context<Take>, max_payment_usdc: u64, args: AttestationArgs) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let deal = &ctx.accounts.deal;

    // 1.
    require!(!ctx.accounts.config.paused, MidpointError::Paused);
    require!(deal.status == DealStatus::Open, MidpointError::DealNotOpen);
    require!(now < deal.expires_at, MidpointError::DealExpired);

    // 2.
    if let Some(allowed) = deal.allowed_buyer {
        require_keys_eq!(
            ctx.accounts.buyer.key(),
            allowed,
            MidpointError::BuyerNotAllowed
        );
    }

    // 3.
    let message = build_message(&deal.key(), deal, &args);
    verify_attestation_ix(
        &ctx.accounts.instructions.to_account_info(),
        &ctx.accounts.config.attester,
        &message,
    )?;

    // 4.
    let latest_issue = now
        .checked_add(MAX_FUTURE_SKEW_SECS)
        .ok_or(MidpointError::AttestationFromFuture)?;
    require!(
        args.issued_at <= latest_issue,
        MidpointError::AttestationFromFuture
    );
    require!(now < args.expires_at, MidpointError::AttestationExpired);
    let ttl = args
        .expires_at
        .checked_sub(args.issued_at)
        .ok_or(MidpointError::AttestationTtlTooLong)?;
    require!(
        ttl <= MAX_ATTESTATION_TTL_SECS,
        MidpointError::AttestationTtlTooLong
    );
    require!(
        args.method == METHOD_CANDLE_ESTIMATE
            && args.window_secs == WINDOW_SECS
            && args.pool_count >= 1,
        MidpointError::UnsupportedMethod
    );

    // 5.
    let payment = payment_usdc(
        deal.token_amount,
        deal.token_decimals,
        args.price_usd_e18,
        ctx.accounts.usdc_mint.decimals,
        deal.discount_bps,
    )?;
    require!(
        payment >= deal.min_proceeds_usdc,
        MidpointError::MinProceedsNotMet
    );
    require!(
        payment <= max_payment_usdc,
        MidpointError::MaxPaymentExceeded
    );

    // 6.
    token_interface::transfer_checked(
        CpiContext::new(
            ctx.accounts.usdc_token_program.key(),
            TransferChecked {
                from: ctx.accounts.buyer_usdc.to_account_info(),
                mint: ctx.accounts.usdc_mint.to_account_info(),
                to: ctx.accounts.seller_usdc.to_account_info(),
                authority: ctx.accounts.buyer.to_account_info(),
            },
        ),
        payment,
        ctx.accounts.usdc_mint.decimals,
    )?;

    // 7 and 8, signed by the deal PDA.
    let seller = deal.seller;
    let deal_id = deal.deal_id.to_le_bytes();
    let seeds: &[&[u8]] = &[DEAL_SEED, seller.as_ref(), &deal_id, &[deal.bump]];
    let signer = &[seeds];
    // The whole balance, not just token_amount: tokens anyone sent to the
    // vault would otherwise block the close below and lock the deal.
    let delivered = vault_balance(&ctx.accounts.vault, deal, &ctx.accounts.deal.key())?;
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.token_mint.to_account_info(),
                to: ctx.accounts.buyer_token_account.to_account_info(),
                authority: ctx.accounts.deal.to_account_info(),
            },
            signer,
        ),
        delivered,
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

    // 9.
    let digest = message_digest(&message);
    let deal_key = ctx.accounts.deal.key();
    let deal = &mut ctx.accounts.deal;
    deal.status = DealStatus::Settled;
    deal.buyer = ctx.accounts.buyer.key();
    deal.payment_usdc = payment;
    deal.price_usd_e18 = args.price_usd_e18;
    deal.attestation_digest = digest;
    deal.settled_at = now;

    emit!(DealSettled {
        deal: deal_key,
        buyer: deal.buyer,
        payment_usdc: payment,
        price_usd_e18: args.price_usd_e18,
        attestation_digest: digest,
        tokens_delivered: delivered,
    });
    Ok(())
}
