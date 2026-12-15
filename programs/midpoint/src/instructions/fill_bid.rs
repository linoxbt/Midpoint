//! `fill_bid`: a seller fills a bid at the attested reference price.
//!
//! Order of operations (all must pass, or the whole transaction reverts):
//! 1. not paused; bid Open (else `BidNotOpen`); bid not expired (else `BidExpired`)
//! 2. the named seller, if any, is the signer; the buyer's tokens and USDC
//!    refund go to the buyer's associated token accounts
//! 3. the Ed25519 instruction before `fill_bid` carries the active attester's
//!    signature over exactly the rebuilt message
//! 4. attestation timing and sanity rules (`attestation::check_terms`)
//! 5. payment > 0, >= seller minimum, <= the bid's escrowed maximum
//! 6. tokens: seller to buyer, exactly `token_amount`
//! 7. USDC: vault to seller (the payment)
//! 8. USDC: the rest of the vault back to the buyer, then close it to the buyer
//! 9. record the settlement and emit `BidFilled`

use anchor_lang::prelude::*;
use anchor_spl::token::Token;
use anchor_spl::token_interface::{
    self, CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked,
};

use super::vault::vault_balance;
use crate::attestation::{build_bid_message, check_attestation, message_digest, AttestationArgs};
use crate::constants::{BID_SEED, BID_VAULT_SEED, CONFIG_SEED};
use crate::errors::MidpointError;
use crate::events::BidFilled;
use crate::math::payment_usdc;
use crate::state::{Bid, Config, DealStatus};
use crate::token_rules::require_associated_token_account;

#[derive(Accounts)]
pub struct FillBid<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,

    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,

    #[account(
        mut,
        seeds = [BID_SEED, bid.buyer.as_ref(), &bid.bid_id.to_le_bytes()],
        bump = bid.bump,
        has_one = buyer,
        has_one = token_mint,
    )]
    pub bid: Box<Account<'info, Bid>>,

    /// CHECK: must be `bid.buyer` (has_one). Receives the vault's rent.
    #[account(mut)]
    pub buyer: UncheckedAccount<'info>,

    pub token_mint: Box<InterfaceAccount<'info, Mint>>,

    /// CHECK: the bid's USDC vault PDA (seeds). Read in the handler by
    /// `vault_balance`, after the status check: a filled or cancelled bid's
    /// vault is closed, and replays must fail with `BidNotOpen`.
    #[account(mut, seeds = [BID_VAULT_SEED, bid.key().as_ref()], bump = bid.vault_bump)]
    pub vault: UncheckedAccount<'info>,

    #[account(
        mut,
        token::mint = token_mint,
        token::authority = seller,
        token::token_program = token_program,
    )]
    pub seller_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    /// The buyer's associated token account (checked in the handler): the
    /// seller picks the accounts, so the tokens must land where the buyer's
    /// wallet shows them.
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
        token::authority = seller,
        token::token_program = usdc_token_program,
    )]
    pub seller_usdc: Box<InterfaceAccount<'info, TokenAccount>>,

    /// The buyer's associated USDC account, for the refund (checked in the handler).
    #[account(
        mut,
        token::mint = usdc_mint,
        token::authority = buyer,
        token::token_program = usdc_token_program,
    )]
    pub buyer_usdc: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(address = bid.token_program @ MidpointError::UnsupportedTokenProgram)]
    pub token_program: Interface<'info, TokenInterface>,

    /// USDC lives under classic SPL Token on every cluster.
    pub usdc_token_program: Program<'info, Token>,

    /// CHECK: address-constrained to the Instructions sysvar.
    #[account(address = solana_sdk_ids::sysvar::instructions::ID)]
    pub instructions: UncheckedAccount<'info>,
}

pub fn handle_fill_bid(
    ctx: Context<FillBid>,
    min_proceeds_usdc: u64,
    args: AttestationArgs,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let bid = &ctx.accounts.bid;

    // 1.
    require!(!ctx.accounts.config.paused, MidpointError::Paused);
    require!(bid.status == DealStatus::Open, MidpointError::BidNotOpen);
    require!(now < bid.expires_at, MidpointError::BidExpired);

    // 2.
    if let Some(allowed) = bid.allowed_seller {
        require_keys_eq!(
            ctx.accounts.seller.key(),
            allowed,
            MidpointError::SellerNotAllowed
        );
    }
    require_associated_token_account(
        &ctx.accounts.buyer_token_account.key(),
        &bid.buyer,
        &bid.token_mint,
        &bid.token_program,
    )?;
    require_associated_token_account(
        &ctx.accounts.buyer_usdc.key(),
        &bid.buyer,
        &ctx.accounts.usdc_mint.key(),
        &ctx.accounts.usdc_token_program.key(),
    )?;

    // 3 and 4.
    let message = build_bid_message(&bid.key(), bid, &args);
    check_attestation(
        &ctx.accounts.instructions.to_account_info(),
        &ctx.accounts.config,
        now,
        &message,
        &args,
    )?;

    // 5.
    let usdc_decimals = ctx.accounts.usdc_mint.decimals;
    let payment = payment_usdc(
        bid.token_amount,
        bid.token_decimals,
        args.price_usd_e18,
        usdc_decimals,
        bid.discount_bps,
    )?;
    require!(
        payment >= min_proceeds_usdc,
        MidpointError::MinProceedsNotMet
    );
    require!(
        payment <= bid.max_payment_usdc,
        MidpointError::MaxPaymentExceeded
    );

    // 6.
    token_interface::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.seller_token_account.to_account_info(),
                mint: ctx.accounts.token_mint.to_account_info(),
                to: ctx.accounts.buyer_token_account.to_account_info(),
                authority: ctx.accounts.seller.to_account_info(),
            },
        ),
        bid.token_amount,
        bid.token_decimals,
    )?;

    // 7 and 8, signed by the bid PDA.
    let buyer = bid.buyer;
    let bid_id = bid.bid_id.to_le_bytes();
    let seeds: &[&[u8]] = &[BID_SEED, buyer.as_ref(), &bid_id, &[bid.bump]];
    let signer = &[seeds];
    let bid_key = ctx.accounts.bid.key();
    // The whole balance, not just max_payment_usdc: USDC anyone sent to the
    // vault would otherwise block the close below and lock the bid.
    let held = vault_balance(
        &ctx.accounts.vault,
        &ctx.accounts.usdc_token_program.key(),
        &ctx.accounts.usdc_mint.key(),
        &bid_key,
    )?;
    // Unreachable: the vault held max_payment_usdc from creation, it can
    // only grow, and payment <= max_payment_usdc was checked above.
    let refund = held
        .checked_sub(payment)
        .ok_or(MidpointError::VaultUnderfunded)?;
    vault_usdc_out(
        ctx.accounts,
        signer,
        ctx.accounts.seller_usdc.to_account_info(),
        payment,
    )?;
    if refund > 0 {
        vault_usdc_out(
            ctx.accounts,
            signer,
            ctx.accounts.buyer_usdc.to_account_info(),
            refund,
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

    // 9.
    let digest = message_digest(&message);
    let bid = &mut ctx.accounts.bid;
    bid.status = DealStatus::Settled;
    bid.seller = ctx.accounts.seller.key();
    bid.payment_usdc = payment;
    bid.price_usd_e18 = args.price_usd_e18;
    bid.attestation_digest = digest;
    bid.settled_at = now;

    emit!(BidFilled {
        bid: bid_key,
        seller: bid.seller,
        payment_usdc: payment,
        price_usd_e18: args.price_usd_e18,
        attestation_digest: digest,
        refund_usdc: refund,
        buyer,
        token_mint: bid.token_mint,
        tokens_delivered: bid.token_amount,
    });
    Ok(())
}

/// Moves `amount` USDC out of the bid vault, signed by the bid PDA.
fn vault_usdc_out<'info>(
    accounts: &FillBid<'info>,
    signer: &[&[&[u8]]],
    to: AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            accounts.usdc_token_program.key(),
            TransferChecked {
                from: accounts.vault.to_account_info(),
                mint: accounts.usdc_mint.to_account_info(),
                to,
                authority: accounts.bid.to_account_info(),
            },
            signer,
        ),
        amount,
        accounts.usdc_mint.decimals,
    )
}
