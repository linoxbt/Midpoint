//! Verifies that the attester signed exactly the message `take` (or
//! `fill_bid`, which uses the same check) expects.
//!
//! The Ed25519 precompile checks a signature before any instruction runs, but
//! it checks whatever its offsets point at. So `take` must prove that the
//! verify instruction checked *its* bytes:
//!
//! 1. `take` runs at the top level, never through CPI (a wrapper could
//!    otherwise sit between the verify instruction and `take`).
//! 2. The verify instruction is the one immediately before `take`.
//! 3. It holds exactly one signature, and every offset points into the verify
//!    instruction itself (index `u16::MAX`), never into another instruction.
//! 4. The public key there is the configured attester, and the message there
//!    is byte-for-byte the message rebuilt from on-chain state.
//!
//! Data layout of a one-signature verify instruction:
//!
//! | Bytes   | Content                                                     |
//! |---------|-------------------------------------------------------------|
//! | 0       | num_signatures = 1                                          |
//! | 1       | padding                                                     |
//! | 2..16   | seven u16 LE: signature_offset, signature_instruction_index, |
//! |         | public_key_offset, public_key_instruction_index,            |
//! |         | message_data_offset, message_data_size,                     |
//! |         | message_instruction_index                                   |
//! | 16..48  | public key (web3.js layout; only the offsets are trusted)   |
//! | 48..112 | signature                                                   |
//! | 112..   | message                                                     |

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::get_stack_height;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

use crate::constants::MESSAGE_LEN;
use crate::errors::MidpointError;

/// Stack height of an instruction invoked directly by the transaction.
pub const TRANSACTION_LEVEL_STACK_HEIGHT: usize = 1;
/// Instruction index meaning "this same instruction" in Ed25519 offsets.
pub const CURRENT_INSTRUCTION: u16 = u16::MAX;
/// Length of the fixed header: count, padding, seven u16 offsets.
pub const HEADER_LEN: usize = 16;

pub const PUBKEY_LEN: usize = 32;
pub const SIGNATURE_LEN: usize = 64;

fn slice(data: &[u8], offset: u16, len: usize) -> Result<&[u8]> {
    let start = usize::from(offset);
    let end = start
        .checked_add(len)
        .ok_or(MidpointError::InvalidEd25519Instruction)?;
    data.get(start..end)
        .ok_or_else(|| error!(MidpointError::InvalidEd25519Instruction))
}

/// Checks the instruction before `take` or `fill_bid` against `attester` and `expected`.
/// `instructions` must be the Instructions sysvar (the `_checked` loaders
/// verify its address).
pub fn verify_attestation_ix(
    instructions: &AccountInfo,
    attester: &Pubkey,
    expected: &[u8; MESSAGE_LEN],
) -> Result<()> {
    // 1. Top level only.
    require!(
        get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT,
        MidpointError::NotTopLevel
    );

    // 2. The verify instruction sits immediately before `take`.
    let current = usize::from(load_current_index_checked(instructions)?);
    require!(current >= 1, MidpointError::MissingEd25519Instruction);
    let ix = load_instruction_at_checked(current - 1, instructions)?;
    require_keys_eq!(
        ix.program_id,
        solana_sdk_ids::ed25519_program::ID,
        MidpointError::MissingEd25519Instruction
    );
    require!(
        ix.accounts.is_empty(),
        MidpointError::InvalidEd25519Instruction
    );

    // 3. Exactly one signature, every part inside this instruction.
    let d = &ix.data;
    require!(
        d.len() >= HEADER_LEN && d[0] == 1,
        MidpointError::InvalidEd25519Instruction
    );
    let u = |i: usize| u16::from_le_bytes([d[i], d[i + 1]]);
    let (sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_len, msg_ix) =
        (u(2), u(4), u(6), u(8), u(10), u(12), u(14));
    require!(
        sig_ix == CURRENT_INSTRUCTION
            && pk_ix == CURRENT_INSTRUCTION
            && msg_ix == CURRENT_INSTRUCTION,
        MidpointError::InvalidEd25519Instruction
    );
    require!(
        usize::from(msg_len) == MESSAGE_LEN,
        MidpointError::InvalidEd25519Instruction
    );
    // The precompile verified these bytes; checking they are in bounds keeps
    // a malformed instruction from passing on a technicality.
    slice(d, sig_off, SIGNATURE_LEN)?;

    // 4. The attester's key and the exact expected bytes.
    require!(
        slice(d, pk_off, PUBKEY_LEN)? == attester.as_ref(),
        MidpointError::AttesterMismatch
    );
    require!(
        slice(d, msg_off, MESSAGE_LEN)? == &expected[..],
        MidpointError::MessageMismatch
    );
    Ok(())
}
