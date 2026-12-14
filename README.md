# Midpoint

Settle large OTC trades in thin Solana tokens at a signed, manipulation-checked
reference price, in one atomic transaction.

Selling $40,000 of a thin token on a DEX can lose a fifth of its value to price
impact. Midpoint lets a seller and a buyer who have already found each other
trade at a reference price instead: the seller escrows tokens with a discount
and a minimum, the buyer sets a maximum, and one transaction pays the seller
and delivers the tokens, or does nothing. It also works the other way round: a
buyer escrows USDC in a **buy request** and any holder (or one named seller)
fills it at the signed price. The price comes from CoinGecko pool data and is
signed only if it passes four manipulation checks.

> **Status (2026-12-13).** The program is live on devnet at
> `8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC`. Deals (create, take in the
> app and through a Blink, verify, cancel) and buy requests (place, fill,
> cancel) pass end to end in a browser against the live site on devnet, with
> prices from recorded CoinGecko data (labelled SIMULATED).

## How it works

```mermaid
sequenceDiagram
    autonumber
    actor Seller
    actor Buyer
    participant App as Midpoint app (Next.js)
    participant CG as CoinGecko onchain API
    participant P as Midpoint program
    Seller->>App: paste mint; preview token rules and price checks
    App->>CG: token + top pools, 1-minute candles per pool
    Seller->>P: create_deal (tokens into escrow, discount, minimum USDC, optional buyer)
    Buyer->>App: open the deal link or Blink, set a maximum USDC
    App->>P: read deal and config from chain
    App->>CG: fresh token snapshot and candles
    App-->>Buyer: 232-byte message signed by the attester (only if all four guards pass), logged first
    Buyer->>P: one transaction: Ed25519 verify + take
    P-->>Seller: USDC (price x amount x (1 - discount))
    P-->>Buyer: the escrowed tokens
```

- The **price signer** (`POST /api/attest`) reads CoinGecko, runs the guards,
  writes the decision and every raw response to a Postgres log, and only then
  signs. It signs a price for one deal, never a transfer.
- The **program** checks that the instruction just before `take` is an Ed25519
  verification of exactly the message it rebuilds from on-chain state (deal,
  mint, program, cluster, expiry, price), by the attester in its config. It then
  computes the payment and checks it against both limits. Only the program
  moves funds.
- **Buy requests** run the same way in reverse: `create_bid` escrows the
  buyer's maximum USDC, and `fill_bid` (sent by the seller, right after the
  Ed25519 verify of a message about the bid) delivers the tokens, pays the
  seller from escrow and returns the rest to the buyer, in one transaction.
- Anyone can **verify** a settled deal in the browser: the signature, the
  signer, the binding to the deal, the payment and the pool list are checked
  against chain data and the logged CoinGecko responses.

## How the CoinGecko API is used

Every signed price is computed from CoinGecko's onchain (GeckoTerminal) data,
on the Analyst plan:

| Endpoint | Used for |
| --- | --- |
| `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | The token's name and symbol, and its pools with reserves, pool age, DEX and live price. |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=…&currency=usd&token={mint}` | Thirty 1-minute candles per pool, for the estimate and the spike check. |

**Methodology.** Up to five pools are considered, picked alternately by
reserves and by 24-hour volume, so pools with large reserves and no trading
cannot crowd out real ones. A pool is eligible if it holds at least $10,000, is
at least 30 minutes old and traded in at least 5 of the last 30 minutes. For
each pool, the estimate is the volume-weighted mean of (high + low + close) / 3
over its last thirty **completed** 1-minute candles: the minute still in
progress is ignored, and no single minute counts for more than 3 times the
window's median volume, so a pumper's own volume cannot drag the estimate
toward the pump. The reference price is the reserve-weighted mean of the
estimates of the pools that remain. It is a candle-based estimate, not a
trade-level VWAP.

**The four guards.** A price is signed only if:

1. **Enough liquidity:** at least $50,000 of reserves across the pools used.
2. **No single pool spiking:** a pool whose live price is more than 8% from its
   own 30-minute estimate is excluded; if excluded pools held more than half of
   the reserves, nothing is signed. A pool whose candles can't be read counts
   as excluded.
3. **Pools agree:** with two or more pools, the estimates may differ by at most 15%.
4. **Token rules:** no mint or freeze authority, a supported token program and
   only allowed extensions; CoinGecko's decimals must match the mint's.

Stale data is refused too: the newest completed candle must be under 3 minutes
old and the pool snapshot under 60 seconds old.

All arithmetic is exact (decimal strings, never binary floats). Responses are
cached for 15 seconds; each attestation costs at most six CoinGecko calls.

**The Pump Test** (`/replay`) runs a real spike through the same code, each
minute evaluated exactly as the live signer would have seen it at that
minute's close: Punch on PumpSwap, 11 Dec 2026. At 08:03 UTC the guards would
sign at $0.0006251 ($416,782.59 of reserves across 2 pools); at 08:13 UTC the
pool closed 173.0% above its estimate and they refuse. Without the 3x-median
cap the spike minute would have dragged the estimate up and the gap would have
been only 53.4%. The page is labelled HISTORICAL REPLAY and cannot sign.

CoinGecko is credited ("Powered by Coingecko API") on every screen that shows
its data.

## How Solana is used

- **An Anchor program** (`programs/midpoint`, Anchor 1.2, SBPF v3) with ten
  instructions: `initialize_config`, `set_config`, `accept_admin`,
  `migrate_config`, `create_deal`, `take`, `cancel`, and for buy requests
  `create_bid`, `fill_bid`, `cancel_bid`.
  Tokens sit in a vault owned by the deal account until `take` or `cancel`;
  a bid's USDC sits in a vault owned by the bid until `fill_bid` or
  `cancel_bid`.
- **Ed25519 signature verification through the instructions sysvar:** `take`
  (and `fill_bid`) reads the preceding native Ed25519 instruction and requires it to verify
  exactly the 232-byte message rebuilt from chain state, with every offset
  inside that instruction. The program also checks the signed price is at most
  60 seconds old by the chain clock, lives at most 60 seconds, reports at least
  $50,000 of liquidity and has consistent pool flags. `take` and `fill_bid`
  must be called at the top level, not through CPI.
- **Atomic settlement:** USDC to the seller and tokens to the buyer in one
  transaction, after both the seller's minimum and the buyer's maximum hold.
- **SPL Token and Token-2022:** the `token2022` build accepts Token-2022 mints
  with metadata-only extensions (pump.fun-style tokens); the classic build
  refuses them.
- **Solana Actions (Blinks):** `/actions.json` and `/api/actions/deal/{deal}`
  let a wallet or X unfurl a deal and take it.
- **In-browser verification** reads the settlement transaction and the order
  account from RPC, checks the Ed25519 signature with `@noble/curves`, and
  re-runs the guards on the logged CoinGecko responses.

## Setup

Prerequisites: Node 22 with pnpm 10 (Corepack), Rust 1.89, Solana CLI 4.1.2,
Anchor 1.2.2, and [gitleaks](https://github.com/gitleaks/gitleaks) 8.30+ for the
pre-commit hook.

```sh
pnpm install                       # also points git at .githooks (gitleaks pre-commit)
cp .env.example app/.env.local     # fill in values; never commit them
anchor build                       # the program (localnet build)
pnpm test                          # TypeScript suites; see "Checks" for the program suites
pnpm dev                           # the app on http://localhost:3000
```

Every variable is described in [`.env.example`](.env.example). For local
development against devnet, `ATTESTER_MODE=fixture` needs no CoinGecko key:
prices then come from a recorded BONK market and every screen says SIMULATED
TEST DATA. `ATTESTER_MODE=live` needs `COINGECKO_API_KEY`, and is the only mode
allowed on mainnet.

## Deployed addresses

| | Devnet | Mainnet-beta |
| --- | --- | --- |
| Program | [`8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC`](https://explorer.solana.com/address/8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC?cluster=devnet) | not yet deployed |
| Config PDA | [`GcU6rMVM8cFfL3qFNPZ31BXSYT9mQh7topZAzhgfbZS6`](https://explorer.solana.com/address/GcU6rMVM8cFfL3qFNPZ31BXSYT9mQh7topZAzhgfbZS6?cluster=devnet) | |
| Attester | `2iaMHyodRspfkr1up6zEmM9Br8vbqUKvDCmFasyQd5tS` (generated by the host; never left it) | |
| Admin | `GPCFfBVrVFYruboQaRJb59DbVZZUNikddr5xAgkXLQPr` | |
| USDC | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| IDL | published (`anchor idl fetch`) | |
| Example settlement | [`T4aA7jyR…`](https://explorer.solana.com/tx/T4aA7jyRGLmxKv1r37Rm242ZxZC8QjkQymKi7MKvrBrbSix7Z2fQP3BkQtz2YKsPJnXkMBuAaXWfktSgXd386xZ?cluster=devnet) (simulated price), signed by the current attester after the upgrade: its [deal page](https://midpoint-fsd3.onrender.com/d/6fJHuEtCMzWiTW3XDV6PpMKWENcERjQz8NqX3zZi5ff3) shows "All seven checks passed" | |
| App | <https://midpoint-fsd3.onrender.com> (free plan: the first load after 15 idle minutes takes about a minute) | |

## Security model and known limitations

- **The attester is trusted for one thing:** that the price it signs passed the
  guards on CoinGecko data. It cannot move funds, change a deal's terms or sign
  for another deal, mint, program, cluster or time. A signed price lives at
  most 60 seconds, and the program refuses one issued more than 60 seconds
  before the chain clock. Both parties' limits hold whatever it signs. Every decision is logged
  with the raw responses before a signature leaves the server, and anyone can
  re-check a settled deal from public data.
- **Upgrade authority and admin** are single keys for the hackathon (deployer
  and a separate admin). Production would move both to a Squads multisig.
- **Admin powers:** pause new settlements (at once), schedule a new attester
  (it takes over only after a one-hour delay, so a stolen admin key cannot
  install its own price signer and settle straight away), and propose a new
  admin, who must accept with their own key. Admin cannot move escrowed funds;
  sellers and buyers can always cancel, even while paused.
- **Open deals can be taken by anyone at the signed price.** The seller's
  minimum still holds, but the form recommends naming the buyer.
- **The price is a 30-minute candle estimate.** A patient attacker who moves
  several pools for half an hour, or a market that genuinely reprices, is not
  stopped by the guards; the seller's minimum and the buyer's maximum are the
  final protection. Thin markets below $50,000 of reserves are refused.
- **CoinGecko is the single price source.** Jupiter's price is shown beside it
  on the verification page but does not gate signing.
- **Not audited.** No independent audit or fuzzing yet. Deployed with small
  amounts only.
- **Replay data** in `/replay` was recorded from CoinGecko's Pro API. Pool
  reserves and the mint account there are the values at recording time, not
  historical.

## Screenshots

Captured from the devnet build on a local validator, in fixture mode (the
SIMULATED TEST DATA badge). Regenerate with `app/e2e/readme-shots.mjs`.

| Seller: the price check before creating a deal | Buyer: the deal page and take |
| --- | --- |
| ![Price check preview: four guards and the pools used](docs/screenshots/1-seller-price-check.png) | ![Deal page with both limits and the take button](docs/screenshots/2-buyer-take.png) |
| **After settlement: verified in the browser** | **The Pump Test: a real spike, refused** |
| ![All seven verification checks passed](docs/screenshots/3-verification.png) | ![Replay chart: would sign at 08:03, refused at 08:13](docs/screenshots/4-pump-test-replay.png) |

## Test results

Run on 2026-12-13; CI runs the same on every push.

| Command | Result |
| --- | --- |
| `cargo test -p midpoint --features localnet` (unit + LiteSVM) | 146 passed |
| `cargo test -p midpoint --features localnet,token2022` | 150 passed |
| `pnpm --filter @midpoint/core test` | 407 passed |
| `pnpm --filter @midpoint/app test` | 226 passed |
| `pnpm --filter @midpoint/app e2e` (two browser sessions) | create, take, take via Blink, verify, cancel: passed against the live Render deployment, on devnet locally, and on a local validator |
| `python3 scripts/mutate-program.py` | 13 planted program bugs, each caught by a failing test |
| `node app/e2e/bid-flow.mjs` (two browser sessions) | place a buy request, fill it, refund checked, cancel a second one: passed against the live Render deployment on devnet and on a local validator |
| `pnpm --filter @midpoint/scripts devnet-e2e --buyer …` (devnet) | signed price, all six bindings checked, settled for exactly the expected 1.840136 USDC |
| `pnpm secrets:scan` (gitleaks, full history) | no leaks |

The program suites cover the spec's cases P1 to P33, the TypeScript suites S1
to S14; the settlement math and message encoding are checked against golden
vectors from an independent Python implementation.

## Attribution

Price data: [Powered by Coingecko API](https://www.coingecko.com/en/api).
Indicative quotes and the second price source: [Jupiter](https://jup.ag).
Reference prices, guard results and savings shown in the app are Midpoint's own
calculations. Midpoint is not a broker and gives no investment advice.

---

# Reference

## Layout

| Path | What |
| --- | --- |
| `programs/midpoint` | Anchor program (Rust): eight instructions (deals and buy requests), token rules, Ed25519 attestation check, settlement math. |
| `test-programs/cpi-proxy` | Test-only program that calls `take` through CPI (suite P18). Never deployed. |
| `packages/core` | `@midpoint/core`: shared TypeScript (guard config, clusters, settlement math, attestation message, `pools_hash`, price encoding, exact decimals, CoinGecko/Jupiter/RPC clients, mint and deal decoding, the guard pipeline and signing). |
| `app` | `@midpoint/app`: Next.js app: API routes (`/api/preview`, `/api/attest`, `/api/quote`), the attestation log (`app/db/migrations`), rate limits, and the UI: the site (`/` pitch, `/replay` Pump Test) and the app under `/app` (Overview, Sell tokens `/app/sell`, Open deals `/app/market`, My deals `/app/deals`, Price check `/app/price-check`) plus deal pages `/d/[deal]` (buyer, cancel, settled summary). `GET /api/deals` lists deals from the chain. `app/e2e` holds the browser end-to-end test and the README screenshot script. |
| `scripts` | `@midpoint/scripts`: operator scripts (attester key, config init, `set-config` admin changes, database migrations, devnet end-to-end check, live cluster-constant check, Pump Test recording), the devnet and mainnet deploy scripts, and the Python reference generators. |
| `test-vectors` | Golden vectors shared by the Rust and TypeScript suites, generated by `scripts/gen_test_vectors.py`. |

## Toolchain

| Tool | Version |
| --- | --- |
| Node | 22 (`.nvmrc`), pnpm 10.28 (via Corepack) |
| Rust | 1.89.0 (`rust-toolchain.toml`) |
| Solana / Agave CLI | 4.1.2 |
| Anchor | 1.2.2 (programs build as SBPF v3) |

Mainnet and devnet have disabled deploys of SBPF v0–v2 programs, so the program
builds as SBPF v3 (Anchor 1.2's default).

## Checks

```sh
# Program: the LiteSVM suites run the built .so files, not the host crate.
anchor build -- --features localnet,token2022
cp target/deploy/midpoint.so target/deploy/midpoint-token2022.so
anchor build -- --features localnet
(cd test-programs/cpi-proxy && cargo build-sbf)
cargo test -p midpoint --features localnet            # unit + LiteSVM
cargo test -p midpoint --features localnet,token2022  # LiteSVM, token2022 build
python3 scripts/mutate-program.py   # plants 13 bugs one at a time; each must fail a test

pnpm typecheck && pnpm lint && pnpm test && pnpm build
pnpm secrets:scan            # gitleaks over git history
python3 scripts/gen_test_vectors.py --check   # golden vectors match the generator
python3 scripts/guard_oracle.py --check       # guard oracle output matches the recorded data
```

Set `MIDPOINT_SO` to test a different binary.

Each cluster is a compile-time feature, and there is no default: every build
names exactly one of `localnet`, `devnet` or `mainnet`
(`anchor build -- --features devnet`), so a deploy cannot pick up the wrong
cluster's constants by accident.

The server refuses to start in production unless every variable in
`.env.example` is set and `RPC_URL` serves the genesis hash, USDC mint and
program for `SOLANA_CLUSTER`.

## Program

| Instruction | Who | What |
| --- | --- | --- |
| `initialize_config` | the program's upgrade authority, once | Sets the attester and USDC mint; the caller becomes admin. |
| `set_config` | admin | Pauses or unpauses at once; schedules a new attester (active after one hour); proposes a new admin. Cannot move funds. |
| `accept_admin` | the proposed admin | Completes an admin handover. |
| `migrate_config` | admin | Grows a config written by the earlier program version to the current layout. Idempotent. |
| `create_deal` | seller | Escrows tokens in a vault owned by the deal, with a minimum USDC price. |
| `take` | buyer | Settles at the attested price: USDC to the seller, tokens to the buyer, in one transaction. |
| `cancel` | seller | Returns the tokens. Works after expiry and while paused. |
| `create_bid` | buyer | Escrows the most USDC the buyer will pay in a vault owned by the bid, for an amount of a token at a discount, optionally for one named seller. |
| `fill_bid` | seller | Settles at the attested price: tokens to the buyer, the payment to the seller from escrow, the rest of the escrow back to the buyer. Fails if the payment exceeds the escrow or is below the seller's own minimum. |
| `cancel_bid` | buyer | Returns all the escrowed USDC. Works after expiry and while paused. |

`take` and `fill_bid` must run at the top level, immediately after an Ed25519 verify
instruction that signs exactly the 232-byte message rebuilt from on-chain
state, with every offset pointing into the verify instruction itself.

Beyond the spec:

- **Only the upgrade authority can initialize.** Otherwise anyone could call
  `initialize_config` first after deployment and install their own attester.
- **The whole vault moves.** `take` and `cancel` move the vault's entire
  balance, so tokens someone sends to the vault cannot block the close and
  lock the deal. `DealSettled.tokens_delivered` and `DealCancelled.token_amount`
  report what actually moved; the price still covers `token_amount` only.
- **A pre-funded vault address does not block a deal.** If someone sends
  lamports to the vault address first, `create_deal` allocates and assigns the
  account instead of creating it.
- **Replays report `DealNotOpen`.** The vault is read inside the handler after
  the status check, so a second `take` or `cancel` gets the right error rather
  than failing on the closed vault.
- Error `ZeroAddress` (6029) and event `ConfigUpdated` were added; existing
  error codes are unchanged.
- **Buy requests** reuse the 232-byte attestation message with the bid's
  address in the deal field. Bids and deals live at different seeds, so a
  price signed for a deal can never fill a bid (test b14). They add error
  `SellerNotAllowed` (6030) and events `BidCreated`, `BidFilled` (with the
  refund) and `BidCancelled`.
- **Hardening after the audit** (`docs/AUDIT.md`): errors `AttestationTooOld`
  (6031), `AttestationWindowInvalid` (6032), `InvalidAttestationFlags` (6033),
  `LiquidityTooLow` (6034), `VaultAccountInvalid` (6035), `VaultUnderfunded`
  (6036), `BidNotOpen` (6037), `BidExpired` (6038); event
  `AttesterRotationScheduled`. The zero address is refused as a named buyer or
  seller. The config grew from 106 to 178 bytes; `migrate_config` moves an old
  one over.

## Price signer engine

`@midpoint/core` holds the price signer's logic; `app/src/server` serves it.

| Module | What |
| --- | --- |
| `guards.ts` | The guard pipeline, pure functions only: candidates, per-pool estimates, guards 1 to 4, the reference price, and a JSON-safe report with every pool's status and reason. |
| `evaluate.ts` | Fetches the inputs (mint account, token snapshot, candles) and runs the pipeline, live or as a replay at a past time. Never signs. |
| `attest.ts` | Signs an accepted live evaluation for one deal. The only module that touches the attester key; not exported from the package index. |
| `coingecko.ts`, `jupiter.ts`, `solana.ts` | API and RPC clients with a 15-second response cache; mint rule checks and Deal/Config decoding. |
| `decimal.ts` | Exact rational arithmetic. Prices and volumes are parsed from their JSON source text and never pass through a binary float. |

The reference price is a **volume-weighted candle-price estimate**: for each
pool, the volume-weighted mean of (high + low + close) / 3 over the last thirty
1-minute candles, then a reserve-weighted mean across pools. It is not a
trade-level VWAP: CoinGecko supplies candles, not individual trades. Candle
volume is in USD when `currency=usd`: for a BONK/SOL pool, the last five
candles summed exactly to the pool's `volume_usd.m5`.

Replay evaluates a past `asOf` from candles before that time, with the close of
the candle containing `asOf` as the live price. Pool reserves, pool age and the
mint account are current-only, because no historical source exists for them.
Replay results are never signed: `evaluate.ts` imports no signing code, and a
test enforces it.

Tests: `test/guards.test.ts` covers S1 to S10, S13 and S14 on simulated data
(every such test is labelled SIMULATED TEST DATA), including each threshold's
exact boundary. `test/recorded-e2e.test.ts` runs the whole pipeline on a real
recorded BONK market and must match `scripts/guard_oracle.py`, an independent
Python implementation using exact fractions.

## API routes

| Route | What |
| --- | --- |
| `POST /api/attest` `{"deal"}` or `{"bid"}` | Reads the deal or buy request and config from chain (never a client-supplied mint), evaluates, logs the decision, then signs. 200 `{messageB64, signatureB64, attesterPubkey, args, guardReport, expiresAt}`; 422 `{rejected, guardReport}`; 400 bad body (both `deal` and `bid`, or unknown fields); 404 not a Midpoint deal; 409 not open or expired (by the cluster clock); 413 body over 1 KB; 429 rate limited (6/min per IP; one evaluation per deal per 15 s, repeats get the cached outcome); 502 upstream down or cluster clock unreadable; 503 with Retry-After: paused, wrong signer key, config missing or unreadable, log or store unavailable, CoinGecko budget spent or rate limited (nothing signed). `issued_at` comes from the cluster clock. |
| `GET /api/deals?scope=open` / `?scope=mine&wallet=`, `GET /api/bids` (same) | Deals and buy requests read from the chain: open ones without a named counterparty, or those a wallet is on, with its side. The RPC filters on the account layout, so only matching orders are read. Cached 10 s per scope and wallet; at most 200 rows, with `truncated: true` when more matched; 60/min per IP. |
| `GET /api/preview?mint=` | Every guard, no signature. Feeds the seller form and buyer preview. Cached 20 s per mint; previews may use at most 60% of the CoinGecko budget, so signing always has room. 30/min per IP. |
| `GET /api/quote?mint=&amount=&payment=` | Indicative Jupiter sell and buy quotes, cached 10 s, mainnet only (409 elsewhere). 30/min per IP. |
| `GET /api/attestations/{digest}` | The logged record of an accepted attestation (message, signature, guard report, pools, source hashes). Immutable; 60/min per IP. |
| `GET /api/attestations/{digest}/sources` | The raw upstream responses behind it, as a JSON download, so their hashes can be checked. |
| `GET /api/price?mint=` | Second source for the verification page: Jupiter Price API v3, mainnet only. |
| `GET/POST /api/actions/deal/{deal}`, `/actions.json` | Solana Actions (Blinks) for taking a deal: GET describes it, POST returns the unsigned `take` transaction for the buyer's wallet. 60/min per IP, checked before any chain read; POST bodies over 2 KB get 413. |
| `POST /api/replay` `{"mint","pool","asOf"}` | The guard engine at a past minute on a recorded market (the Pump Test). A report, never a signature: nothing reachable from this route can sign (test S13). Recorded markets and times only; bodies over 1 KB get 413; 30/min per IP. |
| `GET /api/health`, `GET /api/health?ready=1` | Liveness; with `ready=1`, readiness: the log, the rate-limit store and an RPC config read, each with an 8 s timeout (503 naming the failed check). |

Services in `app/src/server/services` are plain functions with injected
dependencies; the route handlers only parse the request. In fixture mode, `/api/attest`
(200 and 422), `/api/preview` and `/api/attestations/{digest}` carry
`simulated: true`, and the pages show the SIMULATED TEST DATA notice. Deal and
bid lists are real chain reads; quote and price answer 409 off mainnet.

Every response has security headers (a Content-Security-Policy, framing
refused, HSTS, no MIME sniffing). Rate limits key on the client IP from the
host's own proxy header (`TRUSTED_PROXY`), with IPv6 grouped by /64. Server
logs are JSON lines: one `guard_decision` per evaluation (accepted, rejected or
aborted), plus errors, startup retries and log pruning.

**Attestation log.** `pnpm --filter @midpoint/scripts migrate` applies
`app/db/migrations` in order (0001 to 0003) under an advisory lock. Each
decision, accepted or rejected, is one row in `attestations`; the raw upstream
responses are stored once per sha256 in `source_bodies` and linked from
`attestation_sources`. The schema refuses an accepted row without a signature.
Accepted records and their bodies are kept forever. Refusals keep their bodies
for 7 days and their rows for 90; at most 10 refusals per mint per minute keep
bodies at all.

**Environment.** See `.env.example`. `COINGECKO_API_KEY` is needed only with
`ATTESTER_MODE=live`; `JUPITER_API_KEY` is optional. `DATABASE_URL` is
required in production and holds the log and, unless the optional Upstash pair
is set, the rate limits; in development it may be unset, and in-memory versions
are used with a warning. Empty values count as unset. At startup the server checks the cluster's
genesis hash, the USDC mint, that the program is deployed, that the config's
attester (active, or scheduled to become active) is this server's key, and that the log is reachable; production
refuses to start if any check fails.

## Deploying to devnet

Two keys, kept outside the repository (for example `~/midpoint-keys`, mode
600): `deployer.json` (upgrade authority, needs about 6 devnet SOL) and
`admin.json`. The attester key lives only on the app host (`ATTESTER_SEED`, or
`ATTESTER_SECRET_KEY` from `pnpm --filter @midpoint/scripts gen-attester-key`);
the deploy script needs only its public key, in `ATTESTER_PUBKEY`, the first
time.

```sh
KEYS=~/midpoint-keys scripts/deploy-devnet.sh   # build, deploy, check the bytes, IDL, init or migrate the config
pnpm --filter @midpoint/scripts devnet-e2e -- --program-id <ID> --seller <keypair> \
  [--app http://localhost:3000] [--buyer <keypair with devnet USDC>]
```

`devnet-e2e` creates a test token that passes the token rules, opens a deal,
asks the running app for a signed price and checks every bound field; with
`--buyer` it also settles. On devnet the app runs with `ATTESTER_MODE=fixture`.

The deploy sends its upload through RPC (`--use-rpc`): the CLI's direct-to-
validator path opens a websocket that fails behind TLS-intercepting proxies.
`RPC_URL` (server) and `NEXT_PUBLIC_RPC_URL` (browser) must be different
endpoints; the server refuses to start otherwise, so a paid RPC key never
reaches the browser. Free endpoints rate-limit hard: for devnet,
`https://devnet.rpcpool.com` (server) with `https://api.devnet.solana.com`
(browser, which needs websockets) works; OnFinality's public endpoint returned
429s under the browser test. On mainnet, give the browser a domain-restricted
key of its own.

## Deploying to mainnet

Use three new keys made for mainnet (for example in `~/midpoint-keys-mainnet`,
mode 700), never the devnet ones. The deployer needs about 1.9 SOL: the program
rent (about 0.93 SOL for the 359 KB Token-2022 build) is kept, the same again
is lent to a temporary upload buffer and refunded, plus fees.

```sh
CONFIRM=mainnet TOKEN2022=true KEYS=~/midpoint-keys-mainnet \
  RPC_URL='https://mainnet.helius-rpc.com/?api-key=…' scripts/deploy-mainnet.sh
```

The script refuses to run without `CONFIRM=mainnet` and an explicit
`TOKEN2022`, on an RPC whose genesis hash is not mainnet-beta's, with the
devnet keys, or with too little SOL (it says how much more to send). It builds
`--features mainnet[,token2022]`, deploys through RPC, dumps the deployed
program and compares it byte for byte with the build, publishes the IDL,
initializes the config with mainnet USDC, hands admin to `admin.json`, and
prints the environment variables for the app. Re-running it upgrades the
program and re-checks the config.

## Deploying the app

The app is a standard Next.js project in `app/` inside a pnpm workspace.

**Render (the devnet demo):** `render.yaml` is a Blueprint for a web service
linked to an existing Postgres instance named `midpoint`. No secret is typed
anywhere: `DATABASE_URL` comes from the database over Render's private network,
and Render generates `ATTESTER_SEED` itself. On the first deploy the server
refuses to start and logs "this server's attester key is X"; point the program
config at it with `set-config --attester X` and redeploy. Migrations run at
start. The public URL defaults to the service's own (`RENDER_EXTERNAL_URL`).

**Vercel:** import the repository, set the root directory to `app` (Vercel
installs the workspace from the repository root), and set these environment
variables for Production:

| Variable | Value |
| --- | --- |
| `SOLANA_CLUSTER`, `NEXT_PUBLIC_SOLANA_CLUSTER` | `mainnet-beta` (or `devnet`) |
| `RPC_URL` | Paid RPC (Helius or Triton). Server only. |
| `NEXT_PUBLIC_RPC_URL` | A different, public or domain-restricted RPC for the wallet. |
| `NEXT_PUBLIC_PROGRAM_ID` | The deployed program ID. |
| `NEXT_PUBLIC_APP_URL` | The public URL, used in Blinks and share links. |
| `ATTESTER_SECRET_KEY` | From `attester.env`. Server only. Or `ATTESTER_SEED`: the key's 32-byte seed in base64. |
| `ATTESTER_MODE` | `live` (`fixture` is refused on mainnet). |
| `TOKEN2022_ENABLED` | Must match the deployed build. |
| `COINGECKO_API_KEY` | Analyst key. Server only. |
| `JUPITER_API_KEY` | Optional. Server only. |
| `DATABASE_URL` | Postgres (Railway, Supabase or Neon): the attestation log and the rate limits. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Optional: Upstash Redis for rate limits instead of Postgres. |
| `TRUSTED_PROXY` | Which header carries the client IP: `render`, `vercel`, `cloudflare` or `none`. Defaults from the host. |
| `COINGECKO_CALLS_PER_MINUTE` | Optional, default 400: the shared CoinGecko budget. |
| `DATABASE_POOL_MAX`, `DATABASE_STATEMENT_TIMEOUT_MS` | Optional, defaults 5 and 5000. TLS is required for non-private database hosts unless the URL sets `sslmode`. |

Placeholder values from `.env.example` are refused, as is a browser RPC URL
that carries a key.

Create the attestation log once, before the first deploy (re-running is safe;
a changed migration that was already applied is refused):

```sh
DATABASE_URL='postgres://…' pnpm --filter @midpoint/scripts migrate
```

On startup the server checks the cluster, USDC mint, program, config attester
and database, and refuses to serve if any check fails; the reason is in the
function logs. A wrong value stops it at once; an RPC or database that is not
answering yet is retried for about 30 seconds first.

## Operations

All admin changes go through `set-config`, signed by the admin key. It shows
the change, sends one transaction and reads the config back:

```sh
S="pnpm --filter @midpoint/scripts set-config -- --cluster mainnet-beta \
  --program-id <ID> --admin ~/midpoint-keys-mainnet/admin.json"
$S --pause                 # stop create_deal and take (cancel still works)
$S --unpause
$S --attester <PUBKEY>     # schedule a new price signer (active after one hour)
$S --cancel-rotation       # drop a scheduled rotation
$S --new-admin <PUBKEY>    # propose a new admin ...
$S --accept-admin          # ... who then runs this with --admin set to their key
$S --migrate               # grow an old-layout config (also: pnpm migrate-config)
```

Add `--dry-run` to see the change without sending it.

- **Something looks wrong** (bad prices, a suspected key leak, a bug): pause
  first. Sellers can still cancel and get their tokens back while paused.
- **Rotating the attester:** `gen-attester-key` for a new key, then
  `set-config --attester <new pubkey>`. The old key keeps working for one hour;
  after that the program accepts only the new one, so switch the host's key
  (and redeploy) once the hour has passed. The server starts with either the
  active or the scheduled key and signs only while its key is the active one.
  If the old key may be stolen, pause first: pausing is instant, the rotation
  is not.
- **Upgrade authority:** the deployer key can replace the program. Keep it
  offline after the deploy, or move it to a multisig with
  `solana program set-upgrade-authority`.

## The screens

The site (`/`, `/replay`) has a **Launch app** button. The app has a sidebar
(a hamburger drawer on phones) with the pages people use:

- `/app`: Overview: paste a deal or buy request link to open it, your counts
  and your latest deals and requests.
- `/app/market`: Open deals: every open, unexpired deal without a named buyer,
  read from the chain by `GET /api/deals?scope=open`.
- `/app/buy`: Buy tokens: pick a token, the amount, the discount you ask for,
  an optional seller and the most USDC you will pay (suggested at 105% of
  today's payment), then sign `create_bid`; share the `/b/[bid]` link.
- `/app/requests`: Buy requests: every open request without a named seller.
- `/app/deals`: My deals: Selling and Buying tabs for the connected wallet,
  deals and buy requests together.
- `/app/price-check`: run the token rules and the four price checks on any
  mint without creating anything; "Sell this token" opens the sell page with it.
- `/app/sell`: paste a mint; the token check and the price check preview (with its
  data badge and CoinGecko credit) appear; set amount, discount, expiry, an
  optional buyer and the least USDC to accept (suggested at 98% of today's
  payment); sign `create_deal`; share the deal link.
- `/d/[deal]`: the terms, a live price check and the expected payment. "Take
  deal" asks `/api/attest` for a signed price, checks in the browser that the
  signature covers this deal and that the payment fits the buyer's maximum and
  the seller's minimum, then sends compute budget, both idempotent ATA
  creations, the Ed25519 verify and `take` in one transaction. A refused price
  shows the guard report instead. The seller sees "Cancel" (works after expiry
  and while paused).
- `/b/[bid]`: a buy request. A seller sets the least USDC they accept
  (default 1% under today's payment) and presses "Sell into this request":
  the app gets a signed price for the bid, checks it, and sends the Ed25519
  verify and `fill_bid` in one transaction. The buyer sees "Cancel request
  and return USDC".
- The savings meter compares each side with an indicative Jupiter quote on
  mainnet; on devnet it says there is nothing to compare.

- Settled deals and filled buy requests show **Verify it yourself**: the
  browser runs seven checks from public data and the attestation log:
  1. the signed message is extracted from the settlement transaction;
  2. its Ed25519 signature verifies;
  3. the signer is the attester the program accepted at settlement (read from
     that transaction, so past settlements still verify after a rotation;
     today's attester is shown for information);
  4. the message is bound to this order, program and cluster;
  5. the payment and token movements match both limits: the buyer received the
     tokens, the vault or escrow was emptied, and a buy request's remainder was
     refunded;
  6. the logged record has the same message and signer, and its pool list
     hashes to the signed `pools_hash`;
  7. every logged CoinGecko response hashes to its logged value, and the
     guards re-run on those responses give exactly the signed price.
  The panel says "verified" only when all seven ran and passed; if the log or
  the raw responses can't be read it says "partially verified". It finds the
  settlement even behind hundreds of unrelated transactions to the order's
  address.
- `/replay` (the Pump Test): a real price spike from recorded CoinGecko pool
  candles, replayed through the same guard code ten minutes before (would
  sign) and at the spike minute (refused by guard 2), side by side, with the
  candle chart.
  Labelled HISTORICAL REPLAY. See `packages/core/fixtures/pump-replay/`.
- The share panel offers a Blink link (`dial.to`) next to the deal link.

Wallets are found through Wallet Standard (Phantom, Solflare, Backpack); the
browser talks only to `NEXT_PUBLIC_RPC_URL` and the app's own routes.

## Rehearsing locally, without devnet SOL

`scripts/rehearse-local.sh` starts `solana-test-validator` with the devnet
build of the program (upgrade authority = your deployer key) and a stand-in
USDC mint at the devnet USDC address, then initializes the config. Scripts
accept its different genesis hash only with `--local-validator` and a
localhost RPC.

```sh
KEYS=~/midpoint-keys scripts/rehearse-local.sh            # keep running
pnpm --filter @midpoint/scripts local-fund -- --rpc http://127.0.0.1:8899 \
  --usdc-authority ~/midpoint-keys/deployer.json --seller <pubkey> --buyer <pubkey>
cd app && RPC_URL=http://127.0.0.1:8899 NEXT_PUBLIC_RPC_URL=http://localhost:8899 pnpm dev
APP_URL=http://localhost:3000 RPC_URL=http://127.0.0.1:8899 SELLER_KEYPAIR=<file> \
  BUYER_KEYPAIR=<file> TOKEN_MINT=<mint from local-fund> pnpm --filter @midpoint/app e2e
```

The e2e test drives two browser sessions with an injected Wallet Standard test
wallet (signatures are made in Node; no key enters the page): the seller
creates a deal for a named buyer, the buyer takes it, a second deal is
cancelled, and balances are then checked on chain. The same test runs against
devnet once the program is deployed there.

## Golden vectors

The settlement math, the 232-byte attestation message, `pools_hash` and price
encoding each have three implementations: the program (Rust), `@midpoint/core`
(TypeScript) and `scripts/gen_test_vectors.py` (Python, standard library only).
The generator first checks itself against the spec's published math cases,
then writes `test-vectors/math.json` and `test-vectors/message.json`; the Rust
and TypeScript suites must reproduce every value. Never edit the JSON by hand:
change the generator and rerun it.

## Program keypair

`target/deploy/midpoint-keypair.json` is gitignored and must never be
committed. It is the upgrade identity for the program ID in `declare_id!` and
`Anchor.toml`. A fresh clone builds with a throwaway keypair, which is fine for
tests but cannot deploy to the same address.

## License

MIT
