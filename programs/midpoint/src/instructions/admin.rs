//! `initialize_config`, `set_config`, `accept_admin` and `migrate_config`.
//!
//! Only the program's upgrade authority can initialize: otherwise anyone could
//! call `initialize_config` first after deployment and install their own
//! attester. The admin it creates can pause, schedule an attester rotation and
//! propose a new admin, but cannot move escrowed funds.
//!
//! Attester rotation is scheduled, never instant: a new attester becomes the
//! one `take` and `fill_bid` accept only `ATTESTER_ROTATION_DELAY_SECS` after
//! `set_config` names it: 7 days and 1 hour, longer than any deal or bid can
//! live. A stolen admin key therefore cannot install its own attester and sign
//! prices against orders that were open when it acted: every one of them has
//! expired (or been cancelled by its maker, who sees the public rotation)
//! before the new key is accepted. Orders created after the rotation was
//! scheduled were created with it already public.
//! Pausing stays instant: it is the response to a compromised attester key
//! (pause, schedule the replacement, wait out the delay, unpause). The long
//! delay is the price of the guarantee above; the attester key should be
//! protected accordingly.
//!
//! Admin handover takes two steps: `set_config` proposes a key, and that key
//! completes the handover with `accept_admin`, so a typo cannot lock the
//! config.

use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Transfer};

use crate::constants::{ATTESTER_ROTATION_DELAY_SECS, CONFIG_SEED, USDC_MINT};
use crate::errors::MidpointError;
use crate::events::{AttesterRotationScheduled, ConfigUpdated};
use crate::program::Midpoint;
use crate::state::{Config, CONFIG_V1_LEN};

/// Length of a Config account in the current layout, discriminator included.
pub const CONFIG_LEN: usize = 8 + Config::INIT_SPACE;

fn emit_updated(config: &Config) {
    emit!(ConfigUpdated {
        admin: config.admin,
        attester: config.attester,
        paused: config.paused,
        pending_attester: config.pending_attester,
        attester_activates_at: config.attester_activates_at,
        pending_admin: config.pending_admin,
    });
}

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    /// The program's upgrade authority. Becomes the admin and pays rent.
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        init,
        payer = authority,
        space = CONFIG_LEN,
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
    config.clear_pending_attester();
    config.pending_admin = Pubkey::default();

    emit_updated(config);
    Ok(())
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,

    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ MidpointError::Unauthorized)]
    pub config: Account<'info, Config>,
}

/// - `attester`: schedule a rotation to this key, active after the delay.
///   Naming the active attester cancels a scheduled rotation; naming the key
///   already scheduled keeps its schedule.
/// - `paused`: takes effect at once.
/// - `admin`: propose this key as the next admin (it must `accept_admin`).
///   Naming the current admin withdraws a proposal.
///
/// A rotation whose time has come is made permanent first.
pub fn handle_set_config(
    ctx: Context<SetConfig>,
    attester: Option<Pubkey>,
    paused: Option<bool>,
    admin: Option<Pubkey>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let config = &mut ctx.accounts.config;
    config.promote_attester(now);

    if let Some(attester) = attester {
        require_keys_neq!(attester, Pubkey::default(), MidpointError::ZeroAddress);
        if attester == config.attester {
            config.clear_pending_attester();
        } else if attester != config.pending_attester {
            let activates_at = now.saturating_add(ATTESTER_ROTATION_DELAY_SECS);
            config.pending_attester = attester;
            config.attester_activates_at = activates_at;
            emit!(AttesterRotationScheduled {
                attester: config.attester,
                pending_attester: attester,
                activates_at,
            });
        }
    }
    if let Some(paused) = paused {
        config.paused = paused;
    }
    if let Some(admin) = admin {
        require_keys_neq!(admin, Pubkey::default(), MidpointError::ZeroAddress);
        config.pending_admin = if admin == config.admin {
            Pubkey::default()
        } else {
            admin
        };
    }

    emit_updated(config);
    Ok(())
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    /// The key `set_config` proposed. Becomes the admin.
    pub new_admin: Signer<'info>,

    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        constraint = config.pending_admin == new_admin.key() @ MidpointError::Unauthorized,
    )]
    pub config: Account<'info, Config>,
}

pub fn handle_accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let config = &mut ctx.accounts.config;
    config.promote_attester(now);
    config.admin = ctx.accounts.new_admin.key();
    config.pending_admin = Pubkey::default();
    emit_updated(config);
    Ok(())
}

#[derive(Accounts)]
pub struct MigrateConfig<'info> {
    /// The config's admin. Pays the rent for the larger account.
    #[account(mut)]
    pub admin: Signer<'info>,

    /// CHECK: the config PDA (seeds). It may still have the 98-byte layout,
    /// which `Account<Config>` cannot load, so the handler checks the owner,
    /// discriminator, length and admin by hand.
    #[account(mut, seeds = [CONFIG_SEED], bump)]
    pub config: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

/// Grows a Config written before the rotation fields existed to the current
/// size, with no rotation scheduled and no admin proposed. Idempotent: on a
/// config that already has the current size it checks the admin and does
/// nothing else.
pub fn handle_migrate_config(ctx: Context<MigrateConfig>) -> Result<()> {
    let info = ctx.accounts.config.to_account_info();
    require_keys_eq!(
        *info.owner,
        crate::ID,
        anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram
    );
    let len = {
        let data = info.try_borrow_data()?;
        require!(
            data.len() == CONFIG_V1_LEN || data.len() == CONFIG_LEN,
            anchor_lang::error::ErrorCode::AccountDidNotDeserialize
        );
        require!(
            data[..8] == *Config::DISCRIMINATOR,
            anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch
        );
        // admin is the first field in both layouts.
        let admin = Pubkey::new_from_array(data[8..40].try_into().unwrap());
        require_keys_eq!(admin, ctx.accounts.admin.key(), MidpointError::Unauthorized);
        data.len()
    };
    if len == CONFIG_LEN {
        msg!("config already has the current layout");
        return Ok(());
    }

    let rent = Rent::get()?.minimum_balance(CONFIG_LEN);
    let top_up = rent.saturating_sub(info.lamports());
    if top_up > 0 {
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                Transfer {
                    from: ctx.accounts.admin.to_account_info(),
                    to: info.clone(),
                },
            ),
            top_up,
        )?;
    }
    info.resize(CONFIG_LEN)?;
    let mut data = info.try_borrow_mut_data()?;
    // No rotation scheduled, no admin proposed: all zero.
    data[CONFIG_V1_LEN..].fill(0);
    let config = Config::try_deserialize(&mut &data[..])?;
    emit_updated(&config);
    Ok(())
}

#[derive(Accounts)]
pub struct RecoverAttester<'info> {
    /// The program's upgrade authority, not the admin.
    pub authority: Signer<'info>,

    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,

    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ MidpointError::Unauthorized)]
    pub program: Program<'info, Midpoint>,

    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ MidpointError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,
}

/// Replaces the attester at once, for when its key is lost (the host that
/// held it is gone), and cancels any scheduled rotation.
///
/// Only the program's upgrade authority can call it, never the admin, so the
/// guarantee behind the rotation delay is unchanged: a stolen admin key still
/// cannot install its own attester. The upgrade authority could already
/// replace the whole program, so this gives it nothing new; it saves an
/// upgrade. The public `ConfigUpdated` event shows the change. On mainnet
/// the upgrade authority should be a multisig.
pub fn handle_recover_attester(ctx: Context<RecoverAttester>, attester: Pubkey) -> Result<()> {
    require_keys_neq!(attester, Pubkey::default(), MidpointError::ZeroAddress);
    let config = &mut ctx.accounts.config;
    config.attester = attester;
    config.clear_pending_attester();
    emit_updated(config);
    Ok(())
}
