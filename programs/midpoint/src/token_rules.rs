//! Rules for the token being sold, enforced in `create_deal`.
//!
//! | Rule              | Check                                                   | Error                     |
//! |-------------------|---------------------------------------------------------|---------------------------|
//! | Not wrapped SOL   | not the SPL Token or Token-2022 native mint             | NativeMintUnsupported     |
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
//!
//! The native mints (wrapped SOL) have no mint or freeze authority, but a
//! token account of a native mint counts its lamports above rent as its
//! balance: anyone could pre-fund a deal's vault address with lamports, so
//! that the vault starts with a balance and `create_deal` fails with
//! `VaultAmountMismatch` for that (seller, deal_id) forever (audit S16).

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_spl::token::spl_token;
#[cfg(feature = "token2022")]
use anchor_spl::token_2022::spl_token_2022::{
    self,
    extension::{BaseStateWithExtensions, ExtensionType, StateWithExtensions},
};

use crate::constants::{ASSOCIATED_TOKEN_PROGRAM_ID, MAX_TOKEN_DECIMALS};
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

/// SPL Token's native mint (So11111111111111111111111111111111111111112).
pub const SPL_NATIVE_MINT: Pubkey = spl_token::native_mint::ID;
/// Token-2022's native mint (9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP).
pub const TOKEN_2022_NATIVE_MINT: Pubkey = anchor_spl::token_2022::spl_token_2022::native_mint::ID;

/// Whether `key` is either token program's wrapped-SOL mint.
pub fn is_native_mint(key: &Pubkey) -> bool {
    *key == SPL_NATIVE_MINT || *key == TOKEN_2022_NATIVE_MINT
}

/// The associated token account of `wallet` for `mint` under `token_program`.
pub fn associated_token_address(wallet: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[wallet.as_ref(), token_program.as_ref(), mint.as_ref()],
        &ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    .0
}

/// Requires `account` to be `wallet`'s associated token account for `mint`.
///
/// Used for payouts to the party that did not sign: a token account the
/// signer picked could be any account the counterparty owns, including one
/// their wallet does not show (audit S17). The `token::` constraints on the
/// same account still check its mint, owner and program: the owner of a
/// classic SPL Token associated account can be reassigned.
pub fn require_associated_token_account(
    account: &Pubkey,
    wallet: &Pubkey,
    mint: &Pubkey,
    token_program: &Pubkey,
) -> Result<()> {
    require_keys_eq!(
        *account,
        associated_token_address(wallet, mint, token_program),
        MidpointError::NotAssociatedTokenAccount
    );
    Ok(())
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
    require!(
        !is_native_mint(mint.key),
        MidpointError::NativeMintUnsupported
    );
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_mints_are_the_published_addresses() {
        assert_eq!(
            SPL_NATIVE_MINT,
            pubkey!("So11111111111111111111111111111111111111112")
        );
        assert_eq!(
            TOKEN_2022_NATIVE_MINT,
            pubkey!("9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP")
        );
        assert!(is_native_mint(&SPL_NATIVE_MINT));
        assert!(is_native_mint(&TOKEN_2022_NATIVE_MINT));
        assert!(!is_native_mint(&Pubkey::new_unique()));
    }
}
