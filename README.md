# Midpoint

Settle large OTC trades in thin Solana tokens at a signed, manipulation-checked
reference price, in one atomic transaction.

> Status: phase 0 (foundations). The program has no instructions yet.

## Layout

| Path | What |
| --- | --- |
| `programs/midpoint` | Anchor program (Rust). Constants, errors, state and events. |
| `packages/core` | `@midpoint/core`: shared TypeScript (guard config, cluster info, on-chain constant mirror). |
| `app` | `@midpoint/app`: Next.js app (UI, attester and API routes). |
| `test-vectors` | Golden vectors shared by the Rust and TypeScript test suites (phase 1). |

## Toolchain

| Tool | Version |
| --- | --- |
| Node | 22 (`.nvmrc`), pnpm 10.28 (via Corepack) |
| Rust | 1.89.0 (`rust-toolchain.toml`) |
| Solana / Agave CLI | 4.1.2 |
| Anchor | 1.2.2 (programs build as SBPF v3) |

Mainnet and devnet have disabled deploys of SBPF v0–v2 programs, so the program
builds as SBPF v3 (Anchor 1.2's default).

## Setup

```sh
pnpm install                 # also points git at .githooks (gitleaks pre-commit)
cp .env.example app/.env.local   # fill in values; never commit them
```

The pre-commit hook needs [gitleaks](https://github.com/gitleaks/gitleaks) 8.30+
on your `PATH`, and refuses the commit without it.

## Checks

```sh
anchor build                 # builds target/deploy/midpoint.so (needed by the LiteSVM tests)
cargo test -p midpoint       # unit + LiteSVM tests
pnpm typecheck && pnpm lint && pnpm test && pnpm build
pnpm secrets:scan            # gitleaks over git history
```

Each cluster is a compile-time feature: `localnet` (the default), `devnet` and
`mainnet` are mutually exclusive. Deploy builds use
`anchor build -- --no-default-features --features devnet` (or `mainnet`).

The server refuses to start in production unless every variable in
`.env.example` is set and `RPC_URL` serves the genesis hash, USDC mint and
program for `SOLANA_CLUSTER`.

## Program keypair

`target/deploy/midpoint-keypair.json` is gitignored and must never be
committed. It is the upgrade identity for the program ID in `declare_id!` and
`Anchor.toml`. A fresh clone builds with a throwaway keypair, which is fine for
tests but cannot deploy to the same address.

## License

MIT
