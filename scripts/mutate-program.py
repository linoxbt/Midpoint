#!/usr/bin/env python3
"""Mutation check for the on-chain program.

Plants one bug at a time in a scratch copy of programs/midpoint, builds that
copy for SBF, and runs the repo's LiteSVM suites against the mutant (the
suites load the .so named by MIDPOINT_SO). Each mutant must make at least one
test fail; the script exits non-zero if any mutant leaves every test green.

`cargo mutants` does not fit here: it mutates the host crate, while the
suites run the prebuilt SBF binary, so it would report every mutant missed.

Usage: python3 scripts/mutate-program.py [--token2022] [MUTANT ...]   (default: all)

Each mutant names the feature set it is built and tested with (localnet by
default; mutants in Token-2022-only code use localnet,token2022). With
--token2022 every mutant is built and tested with localnet,token2022 instead,
so the Token-2022 suite has to catch it too.

Needs cargo-build-sbf on PATH and the cpi-proxy test program already built.

Not listed, because no test can reach them (defense in depth, documented at
the check): the create-time vault amount check in create_deal.rs (a fresh
vault starts at zero and the mint rules refuse fee-taking and native mints),
and the signature bounds check in ed25519.rs (the precompile already fails a
signature offset out of bounds). The vault-owner check in vault.rs is also
unreachable on-chain, but the suites forge that state, so it is listed.
"""
import os
import shutil
import subprocess
import sys
import tempfile

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = "programs/midpoint/src/"

LOCALNET = "localnet"
TOKEN2022 = "localnet,token2022"

# (name, file, text to replace, replacement[, features]). The text must occur
# exactly once in the file; multi-line text pins which of several similar
# lines is meant. features defaults to LOCALNET.
MUTANTS = [
    # Theft paths (audit M2): remove the constraint that ties an account to its owner.
    ("M2_take_seller", "instructions/take.rs", "        has_one = seller,\n", ""),
    ("M2_fill_bid_buyer", "instructions/fill_bid.rs", "        has_one = buyer,\n", ""),
    (
        "M2_fill_bid_buyer_token_owner",
        "instructions/fill_bid.rs",
        "        token::mint = token_mint,\n        token::authority = buyer,\n",
        "        token::mint = token_mint,\n",
    ),
    ("M2_cancel_bid_buyer", "instructions/cancel_bid.rs", "        has_one = buyer,\n", ""),
    # Attestation rules (audit S4, B18, S13).
    ("S4_age", "attestation.rs", "args.issued_at >= earliest_issue,", "args.issued_at >= earliest_issue - 1_000_000,"),
    ("B18_window", "attestation.rs", "args.issued_at < args.expires_at,\n", "true,\n"),
    (
        "S13_flags",
        "attestation.rs",
        "args.flags & !FLAG_SINGLE_POOL == 0 && single_pool == (args.pool_count == 1),",
        "single_pool || !single_pool,",
    ),
    ("S13_liquidity", "attestation.rs", "args.liquidity_usd_cents >= MIN_LIQUIDITY_USD_CENTS,", "args.liquidity_usd_cents >= 0,"),
    ("S13_pool_count", "attestation.rs", "            && args.pool_count >= 1,", "            && args.pool_count < 255,"),
    # Zero-address counterparties (audit B19).
    ("B19_deal", "instructions/create_deal.rs", "require_keys_neq!(buyer, Pubkey::default(), MidpointError::ZeroAddress);", ""),
    ("B19_bid", "instructions/create_bid.rs", "require_keys_neq!(seller, Pubkey::default(), MidpointError::ZeroAddress);", ""),
    # Admin safety (audit S3, S12).
    (
        "S3_rotation_delay",
        "instructions/admin.rs",
        "let activates_at = now.saturating_add(ATTESTER_ROTATION_DELAY_SECS);",
        "let activates_at = now;",
    ),
    (
        "S12_admin_handover",
        "instructions/admin.rs",
        "config.pending_admin = if admin == config.admin {\n            Pubkey::default()\n        } else {\n            admin\n        };",
        "config.admin = admin;",
    ),
    # cancel_bid pins USDC without the Config (audit B4).
    (
        "B4_cancel_bid_usdc_mint",
        "instructions/cancel_bid.rs",
        "constraint = usdc_mint.key() == USDC_MINT @",
        "constraint = usdc_mint.key() == usdc_mint.key() @",
    ),
    # Rotation outlives every open order (audit S6).
    (
        "S6_rotation_shorter_than_orders",
        "instructions/admin.rs",
        "let activates_at = now.saturating_add(ATTESTER_ROTATION_DELAY_SECS);",
        "let activates_at = now.saturating_add(3_600);",
    ),
    # A signature is usable for at most the TTL (audit S13, second finding).
    ("S13_remaining_life", "attestation.rs", "        args.expires_at <= latest_expiry,\n", "        latest_expiry > 0,\n"),
    # Methods 1 and 2 only.
    (
        "M_method_2_refused",
        "attestation.rs",
        "(args.method == METHOD_CANDLE_VWAP || args.method == METHOD_CANDLE_VWAP_BOUND)",
        "(args.method == METHOD_CANDLE_VWAP)",
    ),
    (
        "M_method_3_accepted",
        "attestation.rs",
        "(args.method == METHOD_CANDLE_VWAP || args.method == METHOD_CANDLE_VWAP_BOUND)",
        "(args.method >= METHOD_CANDLE_VWAP)",
    ),
    # Wrapped SOL (audit S16).
    ("S16_native_mint", "token_rules.rs", "        !is_native_mint(mint.key),\n", "        true,\n"),
    # Payouts to the counterparty's associated accounts only (audit S17): each
# mutant compares the account against the expected address itself.
    (
        "S17_take_seller_usdc",
        "instructions/take.rs",
        "        &ctx.accounts.seller_usdc.key(),\n",
        "        &crate::token_rules::associated_token_address(&deal.seller, &ctx.accounts.usdc_mint.key(), &ctx.accounts.usdc_token_program.key()),\n",
    ),
    (
        "S17_fill_buyer_tokens",
        "instructions/fill_bid.rs",
        "        &ctx.accounts.buyer_token_account.key(),\n",
        "        &crate::token_rules::associated_token_address(&bid.buyer, &bid.token_mint, &bid.token_program),\n",
    ),
    (
        "S17_fill_buyer_usdc",
        "instructions/fill_bid.rs",
        "        &ctx.accounts.buyer_usdc.key(),\n",
        "        &crate::token_rules::associated_token_address(&bid.buyer, &ctx.accounts.usdc_mint.key(), &ctx.accounts.usdc_token_program.key()),\n",
    ),
    # Vault reads (audit S19): the owner check, pinned with forged state.
    (
        "S19_vault_owner",
        "instructions/vault.rs",
        "    require_keys_eq!(\n        state.owner,\n        *owner,",
        "    require_keys_eq!(\n        state.owner,\n        state.owner,",
    ),
    # Ed25519 instruction parsing (audit S19 and the original P15-P18).
    ("E_message_length", "ed25519.rs", "usize::from(msg_len) == MESSAGE_LEN,", "usize::from(msg_len) >= MESSAGE_LEN,"),
    ("E_top_level", "ed25519.rs", "get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT,", "get_stack_height() >= TRANSACTION_LEVEL_STACK_HEIGHT,"),
    ("E_adjacent", "ed25519.rs", "load_instruction_at_checked(current - 1, instructions)?", "load_instruction_at_checked(0, instructions)?"),
    ("E_precompile_id", "ed25519.rs", "        solana_sdk_ids::ed25519_program::ID,\n", "        ix.program_id,\n"),
    ("E_no_accounts", "ed25519.rs", "        ix.accounts.is_empty(),\n", "        true,\n"),
    ("E_one_signature", "ed25519.rs", "d.len() >= HEADER_LEN && d[0] == 1,", "d.len() >= HEADER_LEN && d[0] >= 1,"),
    ("E_offsets_in_self", "ed25519.rs", "        sig_ix == CURRENT_INSTRUCTION\n            && pk_ix == CURRENT_INSTRUCTION\n            && msg_ix == CURRENT_INSTRUCTION,", "        true,"),
    ("E_message_offset_in_self", "ed25519.rs", "            && msg_ix == CURRENT_INSTRUCTION,", "            && msg_ix == msg_ix,"),
    ("E_attester_key", "ed25519.rs", "slice(d, pk_off, PUBKEY_LEN)? == attester.as_ref(),", "!slice(d, pk_off, PUBKEY_LEN)?.is_empty(),"),
    ("E_message_bytes", "ed25519.rs", "slice(d, msg_off, MESSAGE_LEN)? == &expected[..],", "!slice(d, msg_off, MESSAGE_LEN)?.is_empty(),"),
    # Token-2022 extension allowlist: only the token2022 build compiles it.
    (
        "T22_extension_allowlist",
        "token_rules.rs",
        ".all(|e| ALLOWED_MINT_EXTENSIONS.contains(e)),",
        ".all(|e| !ALLOWED_MINT_EXTENSIONS.is_empty() || e == &ExtensionType::Uninitialized),",
        TOKEN2022,
    ),
]


def main() -> int:
    args = sys.argv[1:]
    force_token2022 = "--token2022" in args
    only = {a for a in args if a != "--token2022"}
    unknown = only - {m[0] for m in MUTANTS}
    if unknown:
        print("unknown mutants:", ", ".join(sorted(unknown)))
        return 2
    env = dict(os.environ, CARGO_TARGET_DIR=os.path.join(REPO, "target"))
    survivors = []
    with tempfile.TemporaryDirectory(prefix="midpoint-mutants-") as work:
        scratch = os.path.join(work, "src")
        for mutant in MUTANTS:
            name, rel, old, new = mutant[:4]
            features = TOKEN2022 if force_token2022 else (mutant[4] if len(mutant) > 4 else LOCALNET)
            if only and name not in only:
                continue
            # A fresh copy of the crate per mutant (sources plus manifest).
            crate = os.path.join(scratch, "programs", "midpoint")
            shutil.rmtree(scratch, ignore_errors=True)
            shutil.copytree(os.path.join(REPO, "programs", "midpoint"), crate, ignore=shutil.ignore_patterns("tests", "target"))
            for f in ("Cargo.toml", "Cargo.lock", "rust-toolchain.toml"):
                if os.path.exists(os.path.join(REPO, f)):
                    shutil.copy(os.path.join(REPO, f), os.path.join(scratch, f))
            path = os.path.join(crate, "src", rel)
            text = open(path).read()
            if text.count(old) != 1:
                print(f"== {name}: target text found {text.count(old)} times in {rel}; update this script")
                return 2
            open(path, "w").write(text.replace(old, new))
            print(f"== {name} ({rel}, --features {features})", flush=True)
            out = os.path.join(work, "out", name)
            build = subprocess.run(
                ["cargo", "build-sbf", "--arch", "v3", "--features", features, "--sbf-out-dir", out],
                cwd=crate, env=env, capture_output=True, text=True,
            )
            if build.returncode != 0:
                print("   build failed:\n" + build.stderr[-2000:])
                return 2
            test = subprocess.run(
                ["cargo", "test", "-p", "midpoint", "--features", features, "--no-fail-fast"],
                cwd=REPO, env=dict(env, MIDPOINT_SO=os.path.join(out, "midpoint.so")), capture_output=True, text=True,
            )
            failed = [l[5:-len(" ... FAILED")] for l in test.stdout.splitlines() if l.startswith("test ") and l.endswith(" ... FAILED")]
            if failed:
                print(f"   caught by {len(failed)}: {', '.join(failed[:4])}{' …' if len(failed) > 4 else ''}", flush=True)
            else:
                print("   NOT CAUGHT: every test passed with this bug planted", flush=True)
                survivors.append(name)
    if survivors:
        print("surviving mutants:", ", ".join(survivors))
        return 1
    print("every mutant was caught")
    return 0


if __name__ == "__main__":
    sys.exit(main())
