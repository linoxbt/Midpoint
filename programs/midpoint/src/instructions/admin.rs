//! `initialize_config` and `set_config`.
//!
//! Only the program's upgrade authority can initialize: otherwise anyone could
//! call `initialize_config` first after deployment and install their own
//! attester. The admin it creates can pause, rotate the attester and hand over
//! the admin role, but cannot move escrowed funds.

use anchor_lang::prelude::*;

use crate::constants::{CONFIG_SEED, USDC_MINT};
use crate::errors::MidpointError;
use crate::events::ConfigUpdated;
use crate::program::Midpoint;
use crate::state::Config;

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    /// The program's upgrade authority. Becomes the admin and pays rent.
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        init,
        payer = authority,
        space = 8 + Config::INIT_SPACE,
        seeds = [CONFIG_SEED],
        bump,
    )]
    pub config: Account<'info, Config>,

    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ MidpointError::Unauthorized)]
    pub program: Program<'info, Midpoint>,

    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ MidpointError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,

    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_config(
    ctx: Context<InitializeConfig>,
    attester: Pubkey,
    usdc_mint: Pubkey,
) -> Result<()> {
    require_keys_eq!(usdc_mint, USDC_MINT, MidpointError::InvalidUsdcMint);
    require_keys_neq!(attester, Pubkey::default(), MidpointError::ZeroAddress);

    let config = &mut ctx.accounts.config;
    config.admin = ctx.accounts.authority.key();
    config.attester = attester;
    config.usdc_mint = usdc_mint;
    config.paused = false;
    config.bump = ctx.bumps.config;

    emit!(ConfigUpdated {
        admin: config.admin,
        attester: config.attester,
        paused: config.paused
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,

    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ MidpointError::Unauthorized)]
    pub config: Account<'info, Config>,
}

pub fn handle_set_config(
    ctx: Context<SetConfig>,
    attester: Option<Pubkey>,
    paused: Option<bool>,
    admin: Option<Pubkey>,
) -> Result<()> {
    let config = &mut ctx.accounts.config;
    if let Some(attester) = attester {
        require_keys_neq!(attester, Pubkey::default(), MidpointError::ZeroAddress);
        config.attester = attester;
    }
    if let Some(paused) = paused {
        config.paused = paused;
    }
    if let Some(admin) = admin {
        require_keys_neq!(admin, Pubkey::default(), MidpointError::ZeroAddress);
        config.admin = admin;
    }

    emit!(ConfigUpdated {
        admin: config.admin,
        attester: config.attester,
        paused: config.paused
    });
    Ok(())
}
