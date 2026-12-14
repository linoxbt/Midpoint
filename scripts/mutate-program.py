#!/usr/bin/env python3
"""Mutation check for the on-chain program.

Plants one bug at a time in a scratch copy of programs/midpoint, builds that
copy for SBF, and runs the repo's LiteSVM suites against the mutant (the
suites load the .so named by MIDPOINT_SO). Each mutant must make at least one
test fail; the script exits non-zero if any mutant leaves every test green.

`cargo mutants` does not fit here: it mutates the host crate, while the
suites run the prebuilt SBF binary, so it would report every mutant missed.

Usage: python3 scripts/mutate-program.py [MUTANT ...]   (default: all)
Needs cargo-build-sbf on PATH and the cpi-proxy test program already built.
"""
import os
import shutil
import subprocess
import sys
import tempfile

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = "programs/midpoint/src/"

# (name, file, text to replace, replacement). The text must occur exactly once
# in the file; multi-line text pins which of several similar lines is meant.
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
]


def main() -> int:
    only = set(sys.argv[1:])
    unknown = only - {m[0] for m in MUTANTS}
    if unknown:
        print("unknown mutants:", ", ".join(sorted(unknown)))
        return 2
    env = dict(os.environ, CARGO_TARGET_DIR=os.path.join(REPO, "target"))
    survivors = []
    with tempfile.TemporaryDirectory(prefix="midpoint-mutants-") as work:
        scratch = os.path.join(work, "src")
        for name, rel, old, new in MUTANTS:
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
            print(f"== {name} ({rel})", flush=True)
            out = os.path.join(work, "out", name)
            build = subprocess.run(
                ["cargo", "build-sbf", "--arch", "v3", "--features", "localnet", "--sbf-out-dir", out],
                cwd=crate, env=env, capture_output=True, text=True,
            )
            if build.returncode != 0:
                print("   build failed:\n" + build.stderr[-2000:])
                return 2
            test = subprocess.run(
                ["cargo", "test", "-p", "midpoint", "--features", "localnet", "--no-fail-fast"],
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
