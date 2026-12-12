//! Phase 0 smoke test: the SBPF binary built by `anchor build` loads into
//! LiteSVM and executes. Run `anchor build` before `cargo test`.

use {
    anchor_lang::{prelude::Pubkey, solana_program::instruction::Instruction},
    litesvm::LiteSVM,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

/// Anchor's error code when no instruction matches the 8-byte discriminator.
const INSTRUCTION_FALLBACK_NOT_FOUND: u32 = 101;

fn load_program() -> (LiteSVM, Keypair) {
    let mut svm = LiteSVM::new();
    let bytes = include_bytes!(concat!(
        env!("CARGO_TARGET_TMPDIR"),
        "/../deploy/midpoint.so"
    ));
    svm.add_program(midpoint::id(), bytes)
        .expect("program loads");
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 1_000_000_000).unwrap();
    (svm, payer)
}

#[test]
fn program_binary_loads_and_executes() {
    let (mut svm, payer) = load_program();

    let account = svm
        .get_account(&midpoint::id())
        .expect("program account exists");
    assert!(account.executable, "program account must be executable");

    // No instructions exist yet, so any discriminator must be rejected by
    // Anchor's dispatcher. Reaching that error proves the binary executes.
    let ix = Instruction::new_with_bytes(midpoint::id(), &[0u8; 8], vec![]);
    let blockhash = svm.latest_blockhash();
    let msg = Message::new_with_blockhash(&[ix], Some(&payer.pubkey()), &blockhash);
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[&payer]).unwrap();

    let err = svm
        .send_transaction(tx)
        .expect_err("unknown instruction must fail");
    let logs = err.meta.logs.join("\n");
    assert!(
        logs.contains(&format!("Error Number: {INSTRUCTION_FALLBACK_NOT_FOUND}")),
        "expected InstructionFallbackNotFound, got logs:\n{logs}"
    );
}

#[test]
fn program_id_matches_declared_id() {
    let expected: Pubkey = "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC"
        .parse()
        .unwrap();
    assert_eq!(midpoint::id(), expected);
}
