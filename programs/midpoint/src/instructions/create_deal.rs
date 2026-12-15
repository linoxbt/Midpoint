//! `create_deal`: the seller escrows tokens at a minimum USDC price.

use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Allocate, Assign, CreateAccount, Transfer};
use anchor_spl::token_interface::{
    self, InitializeAccount3, TokenAccount, TokenInterface, TransferChecked,
};

use crate::constants::{
    CONFIG_SEED, DEAL_SEED, DEAL_VERSION, MAX_DEAL_DURATION_SECS, MAX_DISCOUNT_BPS, VAULT_SEED,
};
use crate::errors::MidpointError;
use crate::events::DealCreated;
use crate::state::{Config, Deal, DealStatus};
use crate::token_rules::{check_mint, MintFacts};

#[derive(Accounts)]
#[instruction(deal_id: u64)]
pub struct CreateDeal<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,

    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,

    #[account(
        init,
        payer = seller,
        space = 8 + Deal::INIT_SPACE,
        seeds = [DEAL_SEED, seller.key().as_ref(), &deal_id.to_le_bytes()],
        bump,
    )]
    pub deal: Box<Account<'info, Deal>>,

    /// CHECK: validated by `token_rules::check_mint` before anything else uses it.
    pub token_mint: UncheckedAccount<'info>,

    /// CHECK: the vault PDA. Created and initialized as a token account owned
    /// by the deal PDA in the handler, after the mint passes every rule.
    #[account(mut, seeds = [VAULT_SEED, deal.key().as_ref()], bump)]
    pub vault: UncheckedAccount<'info>,

    #[account(
        mut,
        token::mint = token_mint,
        token::authority = seller,
        token::token_program = token_program,
    )]
    pub seller_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(address = *token_mint.owner @ MidpointError::UnsupportedTokenProgram)]
    pub token_program: Interface<'info, TokenInterface>,

    pub system_program: Program<'info, System>,
}

#[allow(clippy::too_many_arguments)]
pub fn handle_create_deal(
    ctx: Context<CreateDeal>,
    deal_id: u64,
    token_amount: u64,
    min_proceeds_usdc: u64,
    discount_bps: u16,
    expires_at: i64,
    allowed_buyer: Option<Pubkey>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let config = &ctx.accounts.config;

    // Checks, in the spec's order.
    require!(!config.paused, MidpointError::Paused);
    require!(
        token_amount > 0 && min_proceeds_usdc > 0,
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
    if let Some(buyer) = allowed_buyer {
        require_keys_neq!(buyer, Pubkey::default(), MidpointError::ZeroAddress);
    }
    require_keys_neq!(
        ctx.accounts.token_mint.key(),
        config.usdc_mint,
        MidpointError::MintIsUsdc
    );
    let facts = check_mint(&ctx.accounts.token_mint.to_account_info())?;

    create_vault(&ctx, &facts)?;

    token_interface::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.seller_token_account.to_account_info(),
                mint: ctx.accounts.token_mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.seller.to_account_info(),
            },
        ),
        token_amount,
        facts.decimals,
    )?;

    // The vault must hold exactly what the seller escrowed. Defense in depth,
    // unreachable with the mint rules in force: a fresh vault starts at zero
    // and `transfer_checked` moves exactly `token_amount` unless the mint
    // takes a fee (TransferFeeConfig is refused) or is a native mint, whose
    // vault would count pre-funded lamports as balance (refused, audit S16).
    // No LiteSVM test can reach it; it stays in case a later rule change
    // re-admits such a mint.
    let vault_amount = {
        let data = ctx.accounts.vault.try_borrow_data()?;
        TokenAccount::try_deserialize(&mut &data[..])?.amount
    };
    require!(
        vault_amount == token_amount,
        MidpointError::VaultAmountMismatch
    );

    let deal_key = ctx.accounts.deal.key();
    let deal = &mut ctx.accounts.deal;
    deal.version = DEAL_VERSION;
    deal.seller = ctx.accounts.seller.key();
    deal.deal_id = deal_id;
    deal.allowed_buyer = allowed_buyer;
    deal.token_mint = ctx.accounts.token_mint.key();
    deal.token_program = facts.token_program;
    deal.token_decimals = facts.decimals;
    deal.token_amount = token_amount;
    deal.min_proceeds_usdc = min_proceeds_usdc;
    deal.discount_bps = discount_bps;
    deal.created_at = now;
    deal.expires_at = expires_at;
    deal.status = DealStatus::Open;
    deal.buyer = Pubkey::default();
    deal.payment_usdc = 0;
    deal.price_usd_e18 = 0;
    deal.attestation_digest = [0; 32];
    deal.settled_at = 0;
    deal.bump = ctx.bumps.deal;
    deal.vault_bump = ctx.bumps.vault;

    emit!(DealCreated {
        deal: deal_key,
        seller: deal.seller,
        mint: deal.token_mint,
        token_amount,
        min_proceeds_usdc,
        discount_bps,
        expires_at,
    });
    Ok(())
}

/// Creates the vault token account at its PDA, owned by the deal PDA.
///
/// Anyone can send lamports to the vault address before the deal exists,
/// which would make a plain `create_account` fail. In that case the account
/// is topped up to rent exemption, then allocated and assigned instead.
fn create_vault(ctx: &Context<CreateDeal>, facts: &MintFacts) -> Result<()> {
    let deal_key = ctx.accounts.deal.key();
    let seeds: &[&[u8]] = &[VAULT_SEED, deal_key.as_ref(), &[ctx.bumps.vault]];
    let signer = &[seeds];
    let system = ctx.accounts.system_program.key();
    let vault = ctx.accounts.vault.to_account_info();
    let seller = ctx.accounts.seller.to_account_info();
    let rent = Rent::get()?.minimum_balance(facts.vault_len);

    if vault.lamports() == 0 {
        system_program::create_account(
            CpiContext::new_with_signer(
                system,
                CreateAccount {
                    from: seller,
                    to: vault.clone(),
                },
                signer,
            ),
            rent,
            facts.vault_len as u64,
            &facts.token_program,
        )?;
    } else {
        require!(
            vault.data_is_empty() && *vault.owner == system,
            MidpointError::VaultAccountInvalid
        );
        let top_up = rent.saturating_sub(vault.lamports());
        if top_up > 0 {
            system_program::transfer(
                CpiContext::new(
                    system,
                    Transfer {
                        from: seller,
                        to: vault.clone(),
                    },
                ),
                top_up,
            )?;
        }
        system_program::allocate(
            CpiContext::new_with_signer(
                system,
                Allocate {
                    account_to_allocate: vault.clone(),
                },
                signer,
            ),
            facts.vault_len as u64,
        )?;
        system_program::assign(
            CpiContext::new_with_signer(
                system,
                Assign {
                    account_to_assign: vault.clone(),
                },
                signer,
            ),
            &facts.token_program,
        )?;
    }

    token_interface::initialize_account3(CpiContext::new(
        ctx.accounts.token_program.key(),
        InitializeAccount3 {
            account: vault,
            mint: ctx.accounts.token_mint.to_account_info(),
            authority: ctx.accounts.deal.to_account_info(),
        },
    ))
}
