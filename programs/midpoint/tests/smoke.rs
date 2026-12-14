//! Smoke test: the SBPF binary built by `anchor build -- --features localnet`
//! loads into LiteSVM and its dispatcher runs. Build it before
//! `cargo test -p midpoint --features localnet`.

mod common;

use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::instruction::Instruction;
use common::*;

#[test]
fn program_binary_loads_and_rejects_unknown_instructions() {
    let mut env = Env::uninitialized();
    let account = env.svm.get_account(&midpoint::ID).expect("program exists");
    assert!(account.executable, "program account must be executable");

    let payer = env.funded();
    let ix = Instruction::new_with_bytes(midpoint::ID, &[0u8; 8], vec![]);
    assert_anchor_err(
        &env.send(&[ix], &[&payer]),
        AnchorErrorCode::InstructionFallbackNotFound,
    );
}

#[test]
fn program_id_matches_declared_id() {
    let expected: Pubkey = "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC"
        .parse()
        .unwrap();
    assert_eq!(midpoint::ID, expected);
}
