//! Reading the deal's vault in `take` and `cancel`.
//!
//! Both instructions take the vault as an unchecked PDA and read it here,
//! after the deal status check: once a deal is settled or cancelled its vault
//! is closed, and loading it in the accounts struct would fail before the
//! handler could report `DealNotOpen`.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::TokenAccount;

use crate::state::Deal;

/// Checks the vault is the deal's token account and returns its balance.
///
/// The vault address is already pinned by its seeds; these checks make sure
/// the account at that address is the token account `create_deal` made.
pub fn vault_balance(vault: &AccountInfo, deal: &Deal, deal_key: &Pubkey) -> Result<u64> {
    require_keys_eq!(
        *vault.owner,
        deal.token_program,
        anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram
    );
    let data = vault.try_borrow_data()?;
    let state = TokenAccount::try_deserialize(&mut &data[..])?;
    require_keys_eq!(
        state.mint,
        deal.token_mint,
        anchor_lang::error::ErrorCode::ConstraintTokenMint
    );
    require_keys_eq!(
        state.owner,
        *deal_key,
        anchor_lang::error::ErrorCode::ConstraintTokenOwner
    );
    Ok(state.amount)
}
