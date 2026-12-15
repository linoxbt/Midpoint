//! Reading an escrow vault in `take`, `cancel`, `fill_bid` and `cancel_bid`.
//!
//! These instructions take the vault as an unchecked PDA and read it here,
//! after the status check: once a deal or bid is settled or cancelled its
//! vault is closed, and loading it in the accounts struct would fail before
//! the handler could report `DealNotOpen`.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::TokenAccount;

/// Checks the vault is the expected token account and returns its balance.
///
/// The vault address is already pinned by its seeds; these checks make sure
/// the account at that address is the token account the create instruction
/// made: owned by `token_program`, holding `mint`, with `owner` (the deal or
/// bid PDA) as its authority.
pub fn vault_balance(
    vault: &AccountInfo,
    token_program: &Pubkey,
    mint: &Pubkey,
    owner: &Pubkey,
) -> Result<u64> {
    require_keys_eq!(
        *vault.owner,
        *token_program,
        anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram
    );
    let data = vault.try_borrow_data()?;
    let state = TokenAccount::try_deserialize(&mut &data[..])?;
    require_keys_eq!(
        state.mint,
        *mint,
        anchor_lang::error::ErrorCode::ConstraintTokenMint
    );
    // Defense in depth, unreachable on-chain: the vault address is a PDA
    // only this program can create (create_deal / create_bid), always with
    // the deal or bid PDA as its owner, and changing a token account's owner
    // needs that PDA's signature, which the program never gives to
    // SetAuthority. The LiteSVM suites forge such a vault to pin the check
    // (constraints.rs, `forged_vault_with_another_owner_is_refused`).
    require_keys_eq!(
        state.owner,
        *owner,
        anchor_lang::error::ErrorCode::ConstraintTokenOwner
    );
    Ok(state.amount)
}
