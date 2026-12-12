//! Rules for the token being sold, enforced in `create_deal`.
//!
//! | Rule              | Check                                                   | Error                     |
//! |-------------------|---------------------------------------------------------|---------------------------|
//! | Owning program    | SPL Token; Token-2022 only with the `token2022` feature | UnsupportedTokenProgram   |
//! | Mint authority    | None                                                    | MintAuthorityActive       |
//! | Freeze authority  | None                                                    | FreezeAuthorityActive     |
//! | Extensions        | subset of {MetadataPointer, TokenMetadata}              | UnsupportedTokenExtension |
//! | Decimals          | <= 12                                                   | UnsupportedDecimals       |
//!
//! Every other Token-2022 extension (transfer fee, transfer hook, permanent
//! delegate, default account state, confidential transfer, non-transferable,
//! interest-bearing, pausable, ...) is rejected: each one lets someone other
//! than the holder take, freeze, tax or block the escrowed tokens.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_spl::token::spl_token;
#[cfg(feature = "token2022")]
use anchor_spl::token_2022::spl_token_2022::{
    self,
    extension::{BaseStateWithExtensions, ExtensionType, StateWithExtensions},
};

use crate::constants::MAX_TOKEN_DECIMALS;
use crate::errors::MidpointError;

/// Extensions a Token-2022 mint may carry: metadata only.
#[cfg(feature = "token2022")]
pub const ALLOWED_MINT_EXTENSIONS: [ExtensionType; 2] =
    [ExtensionType::MetadataPointer, ExtensionType::TokenMetadata];

/// What `create_deal` needs from a mint that passed every rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MintFacts {
    /// The token program that owns the mint (and must own the vault).
    pub token_program: Pubkey,
    pub decimals: u8,
    /// Size of a token account for this mint, including any account
    /// extensions the mint requires.
    pub vault_len: usize,
}

struct BaseMint {
    mint_authority: Option<Pubkey>,
    freeze_authority: Option<Pubkey>,
    decimals: u8,
}

fn check_base(base: &BaseMint) -> Result<()> {
    require!(
        base.mint_authority.is_none(),
        MidpointError::MintAuthorityActive
    );
    require!(
        base.freeze_authority.is_none(),
        MidpointError::FreezeAuthorityActive
    );
    Ok(())
}

/// Validates `mint` against every rule, in the order of the table above.
pub fn check_mint(mint: &AccountInfo) -> Result<MintFacts> {
    let data = mint.try_borrow_data()?;

    if *mint.owner == spl_token::ID {
        let state = spl_token::state::Mint::unpack(&data)
            .map_err(|_| error!(anchor_lang::error::ErrorCode::AccountDidNotDeserialize))?;
        let base = BaseMint {
            mint_authority: state.mint_authority.into(),
            freeze_authority: state.freeze_authority.into(),
            decimals: state.decimals,
        };
        check_base(&base)?;
        require!(
            base.decimals <= MAX_TOKEN_DECIMALS,
            MidpointError::UnsupportedDecimals
        );
        return Ok(MintFacts {
            token_program: spl_token::ID,
            decimals: base.decimals,
            vault_len: spl_token::state::Account::LEN,
        });
    }

    #[cfg(feature = "token2022")]
    if *mint.owner == spl_token_2022::ID {
        let state = StateWithExtensions::<spl_token_2022::state::Mint>::unpack(&data)
            .map_err(|_| error!(anchor_lang::error::ErrorCode::AccountDidNotDeserialize))?;
        let base = BaseMint {
            mint_authority: state.base.mint_authority.into(),
            freeze_authority: state.base.freeze_authority.into(),
            decimals: state.base.decimals,
        };
        check_base(&base)?;
        let extensions = state
            .get_extension_types()
            .map_err(|_| error!(MidpointError::UnsupportedTokenExtension))?;
        require!(
            extensions
                .iter()
                .all(|e| ALLOWED_MINT_EXTENSIONS.contains(e)),
            MidpointError::UnsupportedTokenExtension
        );
        require!(
            base.decimals <= MAX_TOKEN_DECIMALS,
            MidpointError::UnsupportedDecimals
        );
        let required = ExtensionType::get_required_init_account_extensions(&extensions);
        let vault_len =
            ExtensionType::try_calculate_account_len::<spl_token_2022::state::Account>(&required)
                .map_err(|_| error!(MidpointError::UnsupportedTokenExtension))?;
        return Ok(MintFacts {
            token_program: spl_token_2022::ID,
            decimals: base.decimals,
            vault_len,
        });
    }

    err!(MidpointError::UnsupportedTokenProgram)
}
