<div align="center">

# Midpoint

**Settlement for large OTC trades in thin Solana tokens, at a signed, manipulation-checked reference price, in one atomic transaction.**

[![CI](https://github.com/linoxbt/midpoint/actions/workflows/ci.yml/badge.svg)](https://github.com/linoxbt/midpoint/actions/workflows/ci.yml)
[![Live on Solana devnet](https://img.shields.io/badge/Solana-devnet-14F195)](https://explorer.solana.com/address/8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC?cluster=devnet)
[![Data: CoinGecko API](https://img.shields.io/badge/data-Powered%20by%20Coingecko%20API-8DC63F)](https://www.coingecko.com/en/api)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Live app](https://midpoint-otc.netlify.app) · [Pump Test](https://midpoint-otc.netlify.app/replay) · [Program on Explorer](https://explorer.solana.com/address/8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC?cluster=devnet) · [Audit report](docs/AUDIT.md)

![Midpoint landing page](docs/screenshots/1-landing.png)

</div>

> [!IMPORTANT]
> **The live demo has moved to <https://midpoint-otc.netlify.app>.**
> The URL given in the original submission, `midpoint-fsd3.onrender.com`, no longer serves the app: the Render account that hosted it was suspended on 15 December 2026, after the submission. The app was redeployed the same day from this repository, unchanged in behaviour: the pages are now on **Netlify** (https://midpoint-otc.netlify.app) and the API (price signer, attestation log, order lists, Blinks, faucet) on **Railway** (https://midpoint-api-production-25748c40.up.railway.app). The Solana program, its address and every deal and buy request on devnet are the same. See [Live deployment](#live-deployment) for what changed with the move.

---

## Contents

1. [Overview](#overview)
2. [Features](#features)
3. [Live deployment](#live-deployment)
4. [How it works](#how-it-works)
5. [How the CoinGecko API is used](#how-the-coingecko-api-is-used)
6. [How Solana is used](#how-solana-is-used)
7. [Screenshots](#screenshots)
8. [Getting started](#getting-started)
9. [Repository layout](#repository-layout)
10. [On-chain program](#on-chain-program)
11. [Price signer](#price-signer)
12. [HTTP API](#http-api)
13. [Testing and verification](#testing-and-verification)
14. [Deployment](#deployment)
15. [Operations](#operations)
16. [Security model](#security-model)
17. [Known limitations](#known-limitations)
18. [Hackathon](#hackathon)
19. [Attribution and license](#attribution-and-license)

---

## Overview

### The problem

Selling a $40,000 position in a thin token on a DEX can lose a fifth of its value to price impact. Trading it over the counter instead avoids the slippage, but replaces it with two new problems:

- **What is a fair price?** In a thin market, the quoted price is easy to move, and either side can push it just before the trade.
- **Who settles first?** Whoever sends their half first carries the risk that the other side never sends theirs.

### The solution

Midpoint lets a seller and a buyer trade a block at a **reference price both sides can trust**, settled by a Solana program that holds the funds and moves both sides at once.

1. The **seller escrows** the tokens on-chain with a discount to the reference price, the least USDC they will accept, an expiry and, optionally, a named buyer.
2. When a buyer takes the deal, Midpoint's **price signer** prices the token from CoinGecko's onchain pool data and signs that price only if it passes **four manipulation checks**. The signature covers that one deal, on that program and cluster, for 60 seconds.
3. In **one transaction**, the program verifies the signature, computes the payment, checks it against the seller's minimum and the buyer's maximum, pays the seller and delivers the tokens. If either limit is broken, nothing moves.

It also works in reverse: a buyer escrows USDC in a **buy request**, and any holder (or one named seller) fills it at the same checked price.

Every settled trade can be **re-verified in the browser** by anyone, against the chain and the raw CoinGecko responses logged before the price was signed.

### Who it is for

- **Holders of large positions in long-tail tokens:** teams, treasuries, early investors and funds who need to exit without moving the market.
- **Buyers who want size:** desks and funds who want to accumulate a thin token at a fair price instead of chasing it up a pool.
- **Counterparties who have already agreed a trade** off-platform and need a neutral price and trustless settlement.

---

## Features

|                              |                                                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Escrowed deals**           | Sellers lock tokens in a program-owned vault with a discount, a minimum USDC amount, an expiry and an optional named buyer. They can cancel at any time before settlement, even while the program is paused.                         |
| **Buy requests**             | Buyers lock the most USDC they will pay, for an amount of a token at a discount. A holder fills it; the buyer gets the tokens, the seller gets the payment, and the rest of the escrow returns to the buyer in the same transaction. |
| **Checked reference price**  | A volume-weighted candle-price estimate from CoinGecko's onchain pools quoted in SOL, USDC or USDT, signed only if the liquidity, spike, agreement, token-rule and freshness checks all pass.                                        |
| **Atomic settlement**        | Signature check, payment and delivery happen in one Solana transaction, or not at all.                                                                                                                                               |
| **In-browser verification**  | Eight independent checks re-run every settlement from public data and the attestation log, including that the signed price commits to the exact CoinGecko responses logged.                                                          |
| **Solana Blinks**            | Every deal is a Solana Action, so it can be shared in a post and taken from any Blink-aware wallet or client.                                                                                                                        |
| **Price check**              | Run every check on a devnet test token, or on any **mainnet token with live CoinGecko data** and a Jupiter comparison, without creating anything.                                                                                    |
| **Pump Test**                | A real price spike, replayed minute by minute through the same code: Midpoint would sign before the spike and refuses at its peak.                                                                                                   |
| **SPL Token and Token-2022** | A separate build accepts Token-2022 mints with metadata-only extensions (pump.fun-style tokens) and refuses risky extensions.                                                                                                        |
| **Test-token faucet**        | One click gives a connected devnet wallet a test token it can sell and a little devnet SOL, so anyone can try the full flow.                                                                                                         |
| **Full attestation log**     | Every decision, signed or refused, is stored in Postgres with the raw upstream responses before any signature leaves the server.                                                                                                     |

---

## Live deployment

|                         | Devnet                                                                                                                                                                                                                                                                                                                       | Mainnet-beta                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| App                     | <https://midpoint-otc.netlify.app> (pages), <https://midpoint-api-production-25748c40.up.railway.app> (API)                                                                                                                                                                                                                  | not deployed                                   |
| Program                 | [`8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC`](https://explorer.solana.com/address/8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC?cluster=devnet)                                                                                                                                                                            | not deployed                                   |
| Config PDA              | [`GcU6rMVM8cFfL3qFNPZ31BXSYT9mQh7topZAzhgfbZS6`](https://explorer.solana.com/address/GcU6rMVM8cFfL3qFNPZ31BXSYT9mQh7topZAzhgfbZS6?cluster=devnet)                                                                                                                                                                            |                                                |
| Price signer (attester) | `2iaMHyodRspfkr1up6zEmM9Br8vbqUKvDCmFasyQd5tS` until the rotation; `9Uy84zxxRQANjrrBRJKwtutcaEe2i9EkZ9hr3wtwZW9t` (Railway) from 22 Dec 2026, 20:28 UTC                                                                                                                                                                      |                                                |
| Admin                   | `GPCFfBVrVFYruboQaRJb59DbVZZUNikddr5xAgkXLQPr`                                                                                                                                                                                                                                                                               |                                                |
| USDC mint               | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`                                                                                                                                                                                                                                                                               | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| IDL                     | published on-chain (`anchor idl fetch`)                                                                                                                                                                                                                                                                                      |                                                |
| Example settlement      | [`3SfEsWsh…`](https://explorer.solana.com/tx/3SfEsWshMENHr2NQpA7BeEesr3AazWgwi5QuZDSUq5yfTazgvXW5mVUFnyK6CVwezKgqFLpbM87vk7mkRa2ztUpv?cluster=devnet), deal [`58Ggic6Q…`](https://midpoint-otc.netlify.app/d/58Ggic6QvCAQFzpgfdc3PH8e3kHUxNhmgY49XipWg2KM), settled and verified ("All eight checks passed") before the move |                                                |

> **Devnet data.** CoinGecko has no devnet markets, so on devnet the price signer runs in **fixture mode**: prices come from a recorded real BONK market (12 December 2026) with the token address rewritten, and every screen that shows them carries a **SIMULATED TEST DATA** badge. The **Price check** page also evaluates any **mainnet** token with live CoinGecko data and a Jupiter comparison; those results are labelled **LIVE** and are never signed. Mainnet accepts only live mode, which calls the CoinGecko API on every attestation.
>
> **Hosting.** Pages on Netlify, API on Railway; the browser calls the API directly and the API allows only the Netlify origin through CORS (the Blink routes stay open to any origin, as the Actions spec requires). Until 15 December 2026 both ran as one service on Render, whose account was suspended that day.
>
> **What the move changed.** The price-signing key lived only on Render, which generated it and never released it, so it was lost with the account. The Railway API now signs as a new public address, `9Uy84zxxRQANjrrBRJKwtutcaEe2i9EkZ9hr3wtwZW9t`, which the program was told about through its own rotation rule (scheduled [on-chain](https://explorer.solana.com/tx/m9bjco6RJRkrULgnHNAJTmMM7DL92tnLsVgucEVGEMgyhCaAy86NikMNKyYCqkwUD7YJToR5h2CdvbUqYVvMFnj?cluster=devnet)). That rule makes a new signer wait seven days, so until **22 December 2026, 20:28 UTC** the API refuses to sign prices and new deals cannot settle. Everything else works: browsing, creating and cancelling deals and buy requests, the price check, the Pump Test, Blinks and verification. Escrowed funds are never at risk, because sellers and buyers can always cancel. The price log of trades settled before the move was also in Render's database, so their deal pages can still check everything on-chain but no longer show the logged CoinGecko responses.

### Try it in three minutes

1. Install [Phantom](https://phantom.app) or [Solflare](https://solflare.com) and switch it to **devnet** (Phantom: Settings → Developer settings → Testnet mode → Solana Devnet). On a phone, open the app and use **Open in Phantom** or **Open in Solflare**.
2. Open the [app](https://midpoint-otc.netlify.app/app), connect, and press **Get test tokens** on the Overview page. The faucet sends a test token with revoked mint and freeze authorities (so the program accepts it) and a little devnet SOL for fees.
3. Get devnet USDC from [faucet.circle.com](https://faucet.circle.com) (choose Solana Devnet) if you want to buy.
4. **Sell:** on **Sell tokens**, enter the test token, an amount and a discount; the price check runs before anything is escrowed. Share the deal link or its Blink.
5. **Buy or fill:** take a deal from **Open deals**, or place a **Buy tokens** request that any holder can fill. Both lists already hold listings in the faucet token, open until 22 December: **Buy requests** wants 1,000 tokens each, exactly one faucet claim, so you can sell into one without any USDC.
6. **Verify:** every settled deal and filled request has a **Verify it yourself** panel that re-checks the trade in your browser.
7. **Live data:** on **Price check**, choose **Mainnet token · live** and try BONK, WIF or JUP to see the checks on real CoinGecko data.

---

## How it works

### Architecture

```mermaid
flowchart LR
    subgraph Browser
        UI[Next.js app<br/>seller, buyer, verify]
        W[Solana wallet<br/>Wallet Standard]
    end
    subgraph Server[Midpoint server]
        API[API routes<br/>/api/attest, /api/preview, ...]
        G[Guard pipeline<br/>@midpoint/core]
        S[Attester key<br/>Ed25519]
        DB[(Postgres<br/>attestation log,<br/>rate limits)]
    end
    CG[CoinGecko<br/>onchain API]
    RPC[Solana RPC]
    P[Midpoint program<br/>Anchor]

    UI --> API
    API --> RPC
    API --> G
    G --> CG
    G --> DB
    G --> S
    UI --> W
    W --> P
    UI -. verify .-> RPC
    UI -. verify .-> API
```

### Deal lifecycle

```mermaid
sequenceDiagram
    autonumber
    actor Seller
    actor Buyer
    participant App as Midpoint app
    participant CG as CoinGecko onchain API
    participant P as Midpoint program
    Seller->>App: Paste the mint; preview token rules and price checks
    App->>CG: Token, top pools and 1-minute candles per pool
    Seller->>P: create_deal (tokens into escrow, discount, minimum, expiry, optional buyer)
    Seller-->>Buyer: Share the deal link or Blink
    Buyer->>App: Open the deal, set the most USDC to pay
    App->>P: Read the deal and config from chain
    App->>CG: Fresh token snapshot and candles
    App-->>Buyer: 232-byte message signed by the attester, only if all five checks pass (logged first)
    Buyer->>P: One transaction: Ed25519 verify + take
    P-->>Seller: USDC = price × amount × (1 − discount)
    P-->>Buyer: The escrowed tokens
```

**Buy requests** run the same way in reverse: `create_bid` escrows the buyer's maximum USDC; the seller sends one transaction with an Ed25519 verify of a message about the bid and `fill_bid`, which delivers the tokens, pays the seller from escrow and refunds the rest to the buyer.

### Roles and trust

| Component          | Can                                                                                                           | Cannot                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **Program**        | Hold escrow; move funds only when both limits hold and a valid signed price is present.                       | Be called through CPI for settlement; accept a price for another deal, mint, program or cluster. |
| **Price signer**   | Sign a price for one order, after the checks pass and the decision is logged.                                 | Move funds, change terms, or make a price valid for more than 60 seconds.                        |
| **Admin**          | Pause new settlements at once; schedule a new price signer (active after 7 days and 1 hour); hand over admin. | Touch escrowed funds or block a cancel.                                                          |
| **Seller / buyer** | Set their own limit; cancel their own order at any time before it settles.                                    | Settle outside the other side's limit.                                                           |

---

## How the CoinGecko API is used

CoinGecko's onchain (GeckoTerminal) data is the only price input. Every signed price, every preview and the Pump Test are computed from it.

### Endpoints

| Endpoint                                                                                               | Purpose                                                                                                         |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `GET /onchain/networks/solana/tokens/{mint}?include=top_pools`                                         | Token name, symbol and decimals, and its top pools with reserves, pool age, DEX, 24-hour volume and live price. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=…&currency=usd&token={mint}` | Thirty completed 1-minute candles per pool, for the per-pool estimate and the spike check.                      |

Each attestation costs at most six CoinGecko calls, plus at most one budgeted retry per call after a rate-limit response. Responses are cached for 15 seconds, previews may use at most 60% of the configured per-minute budget so signing always has headroom, and every raw response is hashed and stored with the decision it produced.

### Methodology

1. **Pool selection.** Up to five pools, picked alternately by reserves and by 24-hour volume, so pools with large reserves and no trading cannot crowd out active ones. A pool is eligible with at least $10,000 of reserves, an age of at least 30 minutes, trades in at least 5 of the last 30 minutes, and **a quote token of SOL, USDC or USDT**. CoinGecko prices a pool's reserves and volume through its quote token, so a pool quoted in a token whose price an attacker controls could report any reserves it likes; only these quote assets make reported reserves real capital.
2. **Per-pool estimate.** A volume-weighted candle-price estimate: the volume-weighted mean of (high + low + close) / 3 over the last thirty **completed** 1-minute candles. It is not a trade-level VWAP. A minute counts as completed only if it ended at least 5 seconds before its candle response was fetched, candles off the minute boundary are dropped, and no single minute counts for more than three times the window's median volume, so a pumper's own volume cannot drag the estimate toward the pump.
3. **Reference price.** The reserve-weighted mean of the estimates of the pools that pass. With three or more pools, no single pool weighs more than ten times the median reserve of the others.
4. **Freshness.** Every pool's newest completed candle must be under 3 minutes old (a stale pool counts as excluded), and the token snapshot under 60 seconds old and not from the future.

All arithmetic is exact: prices and volumes are parsed from their JSON source text into rational numbers and never pass through a binary float. Candle volume with `currency=usd` is in US dollars (verified: a BONK/SOL pool's last five candles summed exactly to its `volume_usd.m5`).

### The five checks

A price is signed only if every check passes:

| #   | Check                 | Rule                                                                                                                                                                                                                   |
| --- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Enough liquidity**  | At least $50,000 of reserves across the pools used.                                                                                                                                                                    |
| 2   | **No pool spiking**   | A pool whose live price is more than 8% from its own 30-minute estimate is excluded. If excluded pools held more than half of the reserves, nothing is signed. A pool whose candles cannot be read counts as excluded. |
| 3   | **Pools agree**       | With two or more pools, their estimates differ by at most 15%.                                                                                                                                                         |
| 4   | **Token rules**       | No mint or freeze authority, a supported token program, only allowed extensions, and CoinGecko's decimals present and matching the mint account. Enforced again on-chain.                                              |
| 5   | **Fresh market data** | Every pool used has a completed candle under 3 minutes old and the token snapshot is under 60 seconds old.                                                                                                             |

### The Pump Test

[`/replay`](https://midpoint-otc.netlify.app/replay) replays a real spike through the same code, each minute evaluated exactly as the live signer would have seen it at that minute's close: **Punch / SOL on PumpSwap, 11 December 2026**.

- **08:03 UTC:** all checks pass; Midpoint would sign at **$0.0006251** ($416,782.59 of reserves across two pools).
- **08:13 UTC:** the pool closed **173.0% above its estimate**; check 2 refuses.
- Without the three-times-median volume cap, the spike minute would have dragged the estimate up and the gap would have been only 53.4%.

The page is labelled **HISTORICAL REPLAY**, and nothing reachable from it can sign (enforced by test S13). The recording is in [`packages/core/fixtures/pump-replay`](packages/core/fixtures/pump-replay).

### Attribution

"Powered by Coingecko API", linked to [coingecko.com/en/api](https://www.coingecko.com/en/api), appears on every screen that shows CoinGecko data.

---

## How Solana is used

- **An Anchor program** ([`programs/midpoint`](programs/midpoint), Anchor 1.2, SBPF v3) with ten instructions covering configuration, deals and buy requests. Tokens and USDC sit in vaults owned by the order account until settlement or cancellation.
- **Ed25519 verification through the instructions sysvar.** `take` and `fill_bid` read the native Ed25519 instruction immediately before them and require it to verify exactly the 232-byte message the program rebuilds from on-chain state, with every offset pointing into that instruction. The program also requires the signed price to be at most 60 seconds old by the chain clock, live at most 60 seconds, report at least $50,000 of liquidity, and carry consistent pool flags.
- **Top-level only.** Settlement instructions refuse to run through CPI, so another program cannot wrap them.
- **Atomic settlement.** USDC to the seller and tokens to the buyer in one transaction, only after both the seller's minimum and the buyer's maximum hold.
- **SPL Token and Token-2022.** The `token2022` build accepts Token-2022 mints with metadata-only extensions; the classic build refuses them.
- **Solana Actions (Blinks).** [`/actions.json`](https://midpoint-otc.netlify.app/actions.json) and `/api/actions/deal/{deal}` let any Blink client unfurl a deal and build the `take` transaction for the buyer's wallet.
- **Wallets** connect through Wallet Standard (Phantom, Solflare, Backpack).
- **In-browser verification** reads the settlement transaction and the order account over RPC, checks the Ed25519 signature with `@noble/curves`, and re-runs the checks on the logged CoinGecko responses.

---

## Screenshots

| Seller: the price check before escrow                                                | After settlement: verified in the browser                                                     |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| ![Sell tokens page with the price check preview](docs/screenshots/2-price-check.png) | ![Verify it yourself panel with all eight checks passed](docs/screenshots/3-verification.png) |

![Pump Test chart: would sign at 08:03, refused at 08:13](docs/screenshots/4-pump-test.png)

Captured from the live devnet deployment. Prices on devnet are recorded data and carry the SIMULATED TEST DATA badge.

---

## Getting started

### Prerequisites

| Tool               | Version                                     |
| ------------------ | ------------------------------------------- |
| Node.js            | 22 (see `.nvmrc`) with pnpm 10 via Corepack |
| Rust               | 1.89.0 (pinned in `rust-toolchain.toml`)    |
| Solana / Agave CLI | 4.1.2                                       |
| Anchor             | 1.2.2                                       |
| gitleaks           | 8.30 or later (used by the pre-commit hook) |

### Install and run against devnet

This runs the app locally against the deployed devnet program, with recorded market data and no paid services:

```sh
git clone https://github.com/linoxbt/midpoint.git && cd midpoint
corepack enable && pnpm install          # also enables the pre-commit hooks
pnpm --filter @midpoint/scripts gen-attester-key -- --out ~/midpoint-local/attester
```

The key generator writes a throwaway attester key to `~/midpoint-local/attester.env` (owner-only) and never prints the secret. Create `app/.env.local` (never commit it) with the lines below, then append the key with `cat ~/midpoint-local/attester.env >> app/.env.local`:

```sh
SOLANA_CLUSTER=devnet
NEXT_PUBLIC_SOLANA_CLUSTER=devnet
RPC_URL=https://devnet.rpcpool.com              # server RPC; must differ from the browser's
NEXT_PUBLIC_RPC_URL=https://api.devnet.solana.com
NEXT_PUBLIC_PROGRAM_ID=8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC
ATTESTER_MODE=fixture
# DATABASE_URL unset: in development the log and rate limits are kept in memory.
# COINGECKO_API_KEY=<your key>                  # optional: enables the live mainnet price check
```

```sh
pnpm dev                                 # http://localhost:3000
```

Every page, the price check, previews and the verification of existing settlements work this way. **Settling a new trade locally needs an attester the program trusts:** the shared devnet program only accepts the live site's signer, so your local key's signatures are refused. To settle locally, either run `scripts/rehearse-local.sh` (a local validator with its own program, config and stand-in USDC; see [Local rehearsal](#local-rehearsal-without-devnet-sol)) or deploy your own devnet program with `scripts/deploy-devnet.sh` and point `NEXT_PUBLIC_PROGRAM_ID` at it.

To build and test the program, see [Testing and verification](#testing-and-verification).

### Configuration

Every variable is documented in [`.env.example`](.env.example). The most important:

| Variable                                       | Notes                                                                                               |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `SOLANA_CLUSTER`, `NEXT_PUBLIC_SOLANA_CLUSTER` | `devnet` or `mainnet-beta`; must match.                                                             |
| `RPC_URL` / `NEXT_PUBLIC_RPC_URL`              | Server and browser RPC. They must differ, so a paid server key never reaches the browser.           |
| `NEXT_PUBLIC_PROGRAM_ID`                       | The deployed program.                                                                               |
| `ATTESTER_MODE`                                | `fixture` (recorded data, devnet only) or `live` (CoinGecko on every request; required on mainnet). |
| `ATTESTER_SECRET_KEY` or `ATTESTER_SEED`       | The price signer key. Server only.                                                                  |
| `COINGECKO_API_KEY`                            | Required in live mode. Server only.                                                                 |
| `DATABASE_URL`                                 | Postgres for the attestation log and rate limits. Required in production.                           |

For local development against devnet, `ATTESTER_MODE=fixture` needs no CoinGecko key. In production the server refuses to start unless every required variable is set, placeholders are replaced, and the RPC serves the expected genesis hash, USDC mint and program for `SOLANA_CLUSTER`.

---

## Repository layout

| Path                                                 | Contents                                                                                                                                                                                                                      |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`programs/midpoint`](programs/midpoint)             | The Anchor program: instructions, account state, token rules, Ed25519 attestation check, settlement math, LiteSVM test suites.                                                                                                |
| [`packages/core`](packages/core)                     | `@midpoint/core`: shared TypeScript for the server and browser: guard pipeline, exact decimals, CoinGecko, Jupiter and RPC clients, attestation message and `pools_hash`, PDAs, instruction builders, decoding, verification. |
| [`app`](app)                                         | `@midpoint/app`: Next.js app: the site, the app pages, API routes, attestation log migrations, rate limiting, and browser end-to-end tests in `app/e2e`.                                                                      |
| [`scripts`](scripts)                                 | Operator tooling: deploy scripts for devnet and mainnet, config administration, database migrations, devnet end-to-end check, Pump Test recording, and the independent Python reference implementations.                      |
| [`test-vectors`](test-vectors)                       | Golden vectors shared by the Rust and TypeScript suites.                                                                                                                                                                      |
| [`test-programs/cpi-proxy`](test-programs/cpi-proxy) | Test-only program that tries to call `take` through CPI. Never deployed.                                                                                                                                                      |
| [`docs`](docs)                                       | Audit report, demo script, submission checklist and screenshots.                                                                                                                                                              |

---

## On-chain program

### Instructions

| Instruction         | Signer                  | Effect                                                                                                                                                     |
| ------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize_config` | upgrade authority, once | Sets the attester and USDC mint; the caller becomes admin. Restricted to the upgrade authority so nobody can front-run deployment with their own attester. |
| `set_config`        | admin                   | Pause or unpause at once; schedule a new attester (active after 7 days and 1 hour); propose a new admin.                                                   |
| `accept_admin`      | proposed admin          | Completes an admin handover.                                                                                                                               |
| `migrate_config`    | admin                   | Grows a config written by an earlier program version to the current layout. Idempotent.                                                                    |
| `create_deal`       | seller                  | Escrows tokens in a vault owned by the deal, with discount, minimum USDC, expiry and optional buyer.                                                       |
| `take`              | buyer                   | Settles at the attested price: USDC to the seller, tokens to the buyer.                                                                                    |
| `cancel`            | seller                  | Returns the tokens. Works after expiry and while paused.                                                                                                   |
| `create_bid`        | buyer                   | Escrows the most USDC the buyer will pay, for an amount of a token at a discount, optionally for one named seller.                                         |
| `fill_bid`          | seller                  | Settles at the attested price: tokens to the buyer, payment to the seller, the remainder back to the buyer.                                                |
| `cancel_bid`        | buyer                   | Returns all the escrowed USDC. Works after expiry and while paused.                                                                                        |

### Accounts

| Account    | Seeds                     | Size          | Holds                                                                                      |
| ---------- | ------------------------- | ------------- | ------------------------------------------------------------------------------------------ |
| `Config`   | `"config"`                | 178 bytes     | Admin, pending admin, active and scheduled attester, rotation time, USDC mint, pause flag. |
| `Deal`     | `"deal"`, seller, deal id | 280 bytes     | Terms and status of a deal.                                                                |
| Deal vault | `"vault"`, deal           | token account | The escrowed tokens, owned by the deal.                                                    |
| `Bid`      | `"bid"`, buyer, bid id    | 280 bytes     | Terms and status of a buy request.                                                         |
| Bid vault  | `"bid_vault"`, bid        | token account | The escrowed USDC, owned by the bid.                                                       |

Deals and bids use different seeds, so a price signed for one can never settle the other (test b14).

### Design decisions beyond the base specification

- **The whole vault moves.** Settlement and cancellation move the vault's entire balance, so tokens someone sends to a vault cannot block its closure. Events report what actually moved; the price covers only the agreed amount.
- **A pre-funded vault address does not block a deal.** If someone sends lamports to the vault address first, the program allocates and assigns the account instead of creating it.
- **Replays report the right error.** A second `take` or `cancel` on a finished order fails with `DealNotOpen` rather than a generic missing-account error.
- **The zero address is refused** as a named buyer or seller, so an order cannot be made permanently unfillable.
- **Attester rotation is delayed by 7 days and 1 hour**, longer than any order can stay open, so a stolen admin key cannot install its own price signer before every seller and buyer has had the chance to cancel.

The program defines 41 error codes (6000–6040) ([`errors.rs`](programs/midpoint/src/errors.rs)) and eight events: `DealCreated`, `DealSettled`, `DealCancelled`, `BidCreated`, `BidFilled`, `BidCancelled`, `ConfigUpdated` and `AttesterRotationScheduled`.

### Cluster safety

Each cluster is a compile-time feature with no default: every build names exactly one of `localnet`, `devnet` or `mainnet`, so a deploy cannot pick up another cluster's USDC mint or genesis hash by accident. CI checks the compiled constants against the live clusters.

---

## Price signer

The signing logic lives in `@midpoint/core`; `app/src/server` serves it.

| Module                                    | Responsibility                                                                                                                               |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `guards.ts`                               | Pure guard pipeline: candidates, per-pool estimates, checks 1–4, the reference price, and a JSON report with every pool's status and reason. |
| `evaluate.ts`                             | Fetches inputs (mint account, token snapshot, candles) and runs the pipeline, live or as a replay at a past minute. Never signs.             |
| `attest.ts`                               | Signs an accepted live evaluation for one order. The only module that touches the attester key; not exported from the package index.         |
| `coingecko.ts`, `jupiter.ts`, `solana.ts` | Clients with response caches (15 seconds for CoinGecko, 10 seconds for Jupiter), mint rule checks, and account decoding.                     |
| `decimal.ts`                              | Exact rational arithmetic.                                                                                                                   |

The signed message is 232 bytes and binds the price to the order, mint, program, cluster genesis hash, issue and expiry times, liquidity, pool flags and a 32-byte evidence hash. Its encoding is fixed by golden vectors shared with the Rust program.

Since attestation **method 2**, the evidence hash commits to the evidence itself: `SHA-256("MIDPOINT_POOLS_V2" ‖ pool-list hash ‖ sources digest ‖ evaluated_at ‖ guard engine)`, where the sources digest covers every logged CoinGecko response (its kind, pool, SHA-256 and fetch time) in log order. The server therefore cannot change its log after signing without the browser's verification failing. Older method-1 attestations still verify, with provenance reported as partial.

### Attestation log

Every decision, accepted or refused, is one row in Postgres, written **before** a signature is returned. Raw upstream responses are stored once per SHA-256 and linked to the decisions that used them. The schema refuses an accepted row without a signature. Accepted records are kept indefinitely; refusals keep their raw bodies for 7 days and their rows for 90.

---

## HTTP API

| Route                                                    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/attest`                                       | Body `{"deal"}` or `{"bid"}`. Reads the order and config from chain (never a client-supplied mint), evaluates, logs, then signs. Returns `200` with the message, signature, arguments, guard report and `ageSecs` (how long ago it was issued), or `422` with the guard report when refused; fixture-mode bodies say `simulated: true` with a notice and the recording's SHA-256. JSON bodies only (`415` otherwise). Other statuses: `400`, `404`, `409`, `413`, `429`, `502`, `503`. Rate limited to 6 per minute per IP and one evaluation per order per 15 seconds. |
| `GET /api/preview?mint=[&network=mainnet]`               | Every check, no signature. Cached 20 seconds per mint. With `network=mainnet`, a **live** evaluation of a mainnet token on real CoinGecko data from any deployment, never signed or logged (10 per minute per IP).                                                                                                                                                                                                                                                                                                                                                      |
| `GET /api/deals`, `GET /api/bids`                        | Open orders without a named counterparty (`scope=open`), or a wallet's own (`scope=mine&wallet=`), read from chain.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GET /api/attestations/{digest}`                         | The logged record of an accepted attestation. Immutable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GET /api/attestations/{digest}/sources`                 | The raw upstream responses behind it, so their hashes can be checked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GET /api/quote`, `GET /api/price`                       | Indicative Jupiter quotes and a second price source for comparison, for mainnet tokens (`network=mainnet` on a devnet deployment).                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GET /actions.json`, `GET/POST /api/actions/deal/{deal}` | Solana Actions: describe a deal, and build the unsigned `take` transaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/replay`                                       | The guard engine at a past minute on a recorded market. Returns a report, never a signature.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `GET /api/faucet`, `POST /api/faucet`                    | Devnet only: whether the test-token faucet is on, and a claim of 1,000 test tokens plus 0.05 devnet SOL for `{"wallet"}`, once per wallet and per IP every 24 hours.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET /api/health`, `?ready=1`                            | Liveness, and readiness: the log, the rate-limit store, the RPC, the program not paused, this server's key being the active attester, and the USDC mint.                                                                                                                                                                                                                                                                                                                                                                                                                |

Every response carries security headers (Content-Security-Policy, frame denial, HSTS, no MIME sniffing). Rate limits key on the client IP from the host's trusted proxy header (required in production), with IPv6 grouped by /64, and fail closed when their store is unavailable. Every database call has a client-side deadline.

---

## Testing and verification

All results below are from runs on 15 Dec 2026, against the commit on `main` and, for the browser flows, the live devnet site.

| Suite                                      | Command                                                | Result                                                                                       |
| ------------------------------------------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Program, classic build (unit + LiteSVM)    | `cargo test -p midpoint --features localnet`           | 157 passed                                                                                   |
| Program, Token-2022 build                  | `cargo test -p midpoint --features localnet,token2022` | 161 passed                                                                                   |
| Shared core (TypeScript)                   | `pnpm --filter @midpoint/core test`                    | 450 passed                                                                                   |
| App (TypeScript)                           | `pnpm --filter @midpoint/app test`                     | 325 passed                                                                                   |
| Deal flow in two browsers                  | `pnpm --filter @midpoint/app e2e`                      | Create, take, take through a Blink, all eight checks, cancel: passed on the live devnet site |
| Buy request flow in two browsers           | `node app/e2e/bid-flow.mjs`                            | Place, fill with exact payment and refund, cancel: passed on the live devnet site            |
| Cancel after the refund account was closed | `node app/e2e/cancel-closed-account.mjs`               | Deal and buy request both refunded in full                                                   |
| Mutation testing                           | `python3 scripts/mutate-program.py`                    | 34 planted program bugs, each caught by a failing test                                       |
| Secret scan                                | `pnpm secrets:scan`                                    | No leaks in the full history                                                                 |

Independent cross-checks:

- **Golden vectors.** The settlement math, the 232-byte message, `pools_hash` and price encoding each have three implementations: Rust, TypeScript and a standard-library-only Python generator (`scripts/gen_test_vectors.py`) that first reproduces the specification's published examples. Rust and TypeScript must match every vector; CI fails if the vectors are edited by hand.
- **Guard oracle.** `scripts/guard_oracle.py` is an independent Python implementation of the price checks using exact fractions; it must agree with the TypeScript pipeline on a real recorded market.
- **Coverage.** The program suites cover specification cases P1–P33 and the buy-request cases; the signer suites cover S1–S14, including each threshold's exact boundary.

Run everything locally:

```sh
anchor build -- --features localnet,token2022 && cp target/deploy/midpoint.so target/deploy/midpoint-token2022.so
anchor build -- --features localnet
(cd test-programs/cpi-proxy && cargo build-sbf)
cargo test -p midpoint --features localnet
cargo test -p midpoint --features localnet,token2022
pnpm typecheck && pnpm lint && pnpm test && pnpm build
python3 scripts/gen_test_vectors.py --check && python3 scripts/guard_oracle.py --check
pnpm secrets:scan
```

CI runs formatting, lint for all three cluster builds, both program builds and suites, the TypeScript checks and build, the vector and oracle checks, and a full-history secret scan on every push.

---

## Deployment

### Program, devnet

Keys stay outside the repository (for example `~/midpoint-keys`, mode 600): `deployer.json` (upgrade authority, about 6 devnet SOL) and `admin.json`. The attester key lives only on the app host; the deploy script needs only its public key.

```sh
KEYS=~/midpoint-keys ATTESTER_PUBKEY=<pubkey> scripts/deploy-devnet.sh
pnpm --filter @midpoint/scripts devnet-e2e -- --program-id <ID> --seller <keypair> [--buyer <keypair>]
```

The script builds, deploys, compares the on-chain bytes with the build, publishes the IDL, and initializes or migrates the config.

### Program, mainnet

Use new keys made only for mainnet. The deployer needs about 1.9 SOL, almost all of it refundable rent.

```sh
CONFIRM=mainnet TOKEN2022=true KEYS=~/midpoint-keys-mainnet \
  RPC_URL='https://<paid-rpc>' scripts/deploy-mainnet.sh
```

It refuses to run without `CONFIRM=mainnet` and an explicit `TOKEN2022` choice, on an RPC whose genesis hash is not mainnet-beta's, with devnet keys, or with too little SOL. It then builds, deploys, verifies the bytes, publishes the IDL, initializes the config with mainnet USDC, hands admin to the admin key, and prints the app's environment variables.

### App

The app is a standard Next.js project in `app/`.

- **API on Railway** (the live demo): [`api.Dockerfile`](api.Dockerfile) builds the app and runs migrations at start. Set the variables from [`.env.example`](.env.example) with `TRUSTED_PROXY=railway`, `DATABASE_URL=${{Postgres.DATABASE_URL}}` and `FRONTEND_ORIGIN` set to the pages origin. Generate the attester and faucet seeds with Railway's `${{secret(43, "A-Za-z0-9+/")}}=` function, so no key is ever typed or seen; the only secret entered by hand is `COINGECKO_API_KEY`.
- **Pages on Netlify** (the live demo): [`netlify.toml`](netlify.toml) builds the same app with `MIDPOINT_ROLE=frontend` and `NEXT_PUBLIC_API_URL` pointing at the API. The browser calls the API directly, and `/api/*` on the pages host is rewritten there too.
- **One Node host instead:** set the root directory to `app`, provide the variables from `.env.example`, and run `pnpm --filter @midpoint/scripts migrate` once against the database. [`render.yaml`](render.yaml) is the Blueprint the first demo used on Render.

On startup the server checks the cluster, USDC mint, program, config attester and database, and refuses to serve if any check fails.

### Local rehearsal without devnet SOL

`scripts/rehearse-local.sh` starts a local validator with the devnet build and a stand-in USDC mint at the devnet address, then initializes the config, so the full browser flow runs locally.

---

## Operations

All admin changes go through one script, signed by the admin key. It shows the change, sends one transaction and reads the config back. Add `--dry-run` to preview.

```sh
S="pnpm --filter @midpoint/scripts set-config -- --cluster mainnet-beta --program-id <ID> --admin <admin.json>"
$S --pause                 # stop new settlements (cancels still work)
$S --unpause
$S --attester <PUBKEY>     # schedule a new price signer, active after 7 days and 1 hour
$S --cancel-rotation
$S --new-admin <PUBKEY>    # propose a new admin, who then runs --accept-admin
$S --migrate               # grow an old-layout config
```

- **Incident response:** pause first. Pausing is instant; sellers and buyers can still cancel and recover their funds.
- **Rotating the price signer:** generate a new key, schedule it, and switch the host to it once the hour has passed. The server starts with either the active or the scheduled key and signs only while its key is active.
- **Upgrade authority:** keep the deployer key offline after deployment, or move it to a multisig.

---

## Security model

- **The price signer is trusted for one claim only:** that the price it signed passed the checks on CoinGecko data at that moment. It cannot move funds, change an order's terms, or sign for another order, mint, program, cluster or time. Both parties' limits hold whatever it signs.
- **Everything it signs is auditable.** Each decision is logged with the raw responses before a signature leaves the server, and anyone can re-check a settlement from public data.
- **Funds are only ever moved by the program**, and only in the same transaction as a valid signed price, within both limits.
- **Cancels always work**, including after expiry and while paused, so funds can never be locked by the admin.
- **Secrets never reach the browser.** The server and browser RPC endpoints must differ and server-only variables are never bundled. A gitleaks scan of staged changes runs on every commit, and a full-history scan runs in CI.
- **Upgrade authority.** The program is upgradeable, and whoever holds the upgrade authority could deploy code that moves every vault; none of the on-chain safeguards bind that key. On devnet it is a single key kept offline. For mainnet, `scripts/deploy-mainnet.sh` refuses to finish unless the authority is handed to a multisig (`MULTISIG_UPGRADE_AUTHORITY`, for example a Squads vault with a timelock) or the operator explicitly accepts a single key; `scripts/set-upgrade-authority.sh` moves it later.

A full audit of the program, server, price checks, frontend and deployment, with the status of every finding, is in [`docs/AUDIT.md`](docs/AUDIT.md).

---

## Known limitations

- **Not independently audited.** The code has been reviewed and mutation-tested, but has had no external security audit. Use small amounts only.
- **Single keys.** The upgrade authority and admin are single keys for the hackathon; production would move both to a multisig and the attester key to a hardware or cloud key store.
- **The reference price is a 30-minute candle estimate.** A patient attacker who moves several pools for half an hour, or a market that genuinely reprices, is not stopped by the checks; the seller's minimum and the buyer's maximum are the final protection. Markets under $50,000 of reserves are refused.
- **One price source.** CoinGecko is the only input that gates signing; Jupiter is shown for comparison on mainnet only.
- **Open deals can be taken by anyone** at the signed price. The seller's minimum still holds, and the form recommends naming the buyer.
- **Replay data** reflects pool reserves and the mint account at recording time, not historical values, because no historical source exists for them.

---

## Hackathon

Midpoint is an entry to the **Long Tail** hackathon by CoinGecko API and Superteam, in the **Trading & Financial Markets** track. It is a new project, designed and built from scratch during the hackathon (from 1 December 2026): the program, the price signer, the app, the tests and the deployment.

---

## Attribution and license

- Price data: [Powered by Coingecko API](https://www.coingecko.com/en/api).
- Indicative quotes and the comparison price on mainnet: [Jupiter](https://jup.ag).
- Reference prices, check results and savings shown in the app are Midpoint's own calculations. Midpoint is not a broker and gives no investment advice.

Released under the [MIT License](LICENSE).
