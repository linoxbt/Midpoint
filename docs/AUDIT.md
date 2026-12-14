# Audit status

Findings from the full audit of commit `a41ae58` (14 Dec 2026), and what became of each
(fixes merged 14-15 Dec 2026).
Severity: High, Medium, Low. Status: open, fixed (with how it was verified), or
accepted (with the reason it stays).

## Missing or incomplete

| ID | Sev | Finding | Status |
|---|---|---|---|
| M1 | High | README example settlement no longer verifies (signed by the old devnet attester) | fixed: new example settlement under the current signer, verified on the live site (see README) |
| M2 | High | Four security constraints in the program have no test that fails when they are removed | fixed: `tests/constraints.rs` names each theft path; deleting each constraint makes its test fail (`scripts/mutate-program.py`) |
| M3 | Medium | Filled buy requests have no verification panel, guard report or CoinGecko credit | fixed: settled buy-request pages show the verification panel, guard report and CoinGecko credit |
| M4 | Medium | Verification ignores token delivery, its hash check is circular, guard values are not recomputed, skipped steps count as passed | fixed: seven checks, including token delivery, the pools hash, re-hashed raw responses and a guard re-run; a skipped check gives "partial", never "verified" |
| M5 | Medium | No structured decision logs or error reporting | fixed: JSON `guard_decision` lines for every evaluation, plus error, retry and pruning logs; `onRequestError` hook (no Sentry) |
| M6 | Medium | Deal and buy-request pages never refresh the price preview | fixed: preview re-runs every 30 s while visible and right before asking for a signed price |
| M7 | Low | Pump Test runs stacked, spec says side by side | fixed: side by side from the `lg` breakpoint |
| M8 | Low | No way to create a second deal or buy request without reloading | fixed: "Create another deal" / "Place another request"; forms start fresh |
| M9 | Low | Program test gaps: fill_bid P15-P18, Token-2022 bids and cancel, more Token-2022 extensions, no bid golden vector | fixed: fill_bid versions of P15-P18, Token-2022 bid fill and cancel, seven refused extensions, a buy-request golden vector |
| M10 | Low | Docs drift from the code | fixed: README, demo script and submission checklist rewritten against the code |
| M11 | Low | Landing header has a Pump Test link next to Launch app | accepted: the Pump Test is the strongest proof of the price checks, so the landing header keeps a link to it |
| M12 | Low | Dead and duplicated code | fixed: dead exports, components and styles removed; spl-token dropped from the scripts |
| M13 | Low | No mainnet deploy or demo video | accepted for the hackathon: devnet is allowed by the track; the demo video needs the project owner |

## Bugs

| ID | Sev | Finding | Status |
|---|---|---|---|
| B1 | High | Cancel fails if the seller's token account or the buyer's USDC account was closed | fixed: cancel transactions recreate the refund account; `app/e2e/cancel-closed-account.mjs` |
| B2 | Medium | Sell and Buy forms keep the previous token's terms after the mint field changes | fixed: terms hide and submit disables as soon as the mint field changes |
| B3 | Medium | RPC errors shown as a zero balance, which disables submit | fixed: RPC errors show "unknown" with Try again and never block submit |
| B4 | Medium | Store failures in /api/attest return a bare 500; a failed cache write loses the signature | fixed: 503 with Retry-After; a failed cache write still returns the signature |
| B5 | Medium | 25 spam transactions hide a settlement from verification | fixed: the search pages back through up to 1,000 signatures |
| B6 | Medium | deploy-devnet.sh re-checks a stale attester key, has no genesis guard, inherits RPC_URL | fixed: genesis guard, own RPC variable, attester read from chain, deployed bytes checked |
| B7 | Medium | README key-rotation runbook contradicts the startup check | fixed: runbook matches the scheduled rotation and the startup check |
| B8 | Low | Expiry has no minimum and accepts hex and exponent input | fixed: plain decimal hours, 10 minutes to 7 days |
| B9 | Low | Verification can report "no take transaction" right after a take | fixed: a just-sent signature is checked first and retried until indexed |
| B10 | Low | Drawer leaves the page unscrollable after a resize; back/forward does not close it | fixed: the drawer closes on route change and on widening |
| B11 | Low | Per-deal lock shorter than the worst-case evaluation; a duplicate digest gives a false 503 | fixed: 90 s lock released once cached; a duplicate record returns the existing row |
| B12 | Low | USDC amounts truncated to cents | fixed: up to six decimals below $1, exact value on hover |
| B13 | Low | Token check shows "None" for data it never read | fixed: "Not read" for fields it could not read |
| B14 | Low | Deal and buy-request wording mixed; Overview opens /b/ links at /d/ | fixed: wording per order type; Overview opens /b/ links on /b/ |
| B15 | Low | Startup exits on a transient RPC or database error | fixed: transient failures retried for about 30 s; wrong values still stop at once |
| B16 | Low | Reduced motion leaves animation delays in place | fixed: reduced motion zeroes delays too |
| B17 | Low | A plain `anchor build` produces a localnet binary | fixed: no default cluster feature; a build without one fails to compile |
| B18 | Low | Program accepts an attestation that expires before it was issued | fixed: `AttestationWindowInvalid` |
| B19 | Low | Program accepts the all-zero address as a named counterparty | fixed: `ZeroAddress` for a named buyer or seller; forms refuse it too |
| B20 | Low | Fixture guard reports say mode "live" | fixed: fixture reports say mode "fixture" and records are marked simulated |
| B21 | Low | /d/notanaddress returns 200; stale errors after wallet switch; no double-submit guard; wallet errors swallowed | fixed: real 404s, per-wallet errors, double-submit guards, wallet errors shown |
| B22 | Low | Fill transaction close to the 1,232-byte limit | partly fixed: existing accounts are no longer created again (fill 1,082 bytes, take 1,123 at most) and oversize transactions are refused before signing; versioned transactions with lookup tables not adopted |

## Security

| ID | Sev | Finding | Status |
|---|---|---|---|
| S1 | High | Base58 decoding is super-linear, runs before rate limits, and two routes read unbounded bodies: one request freezes the server | fixed: linear, length-capped base58; body caps with 413; a 1 MB input is refused in under 50 ms |
| S2 | High | Price estimate includes the unfinished current candle and lets one high-volume candle dominate | fixed: completed candles only, each candle's weight capped at 3x the window median (Pump Test now refuses at 173.0%) |
| S3 | Medium | Admin can swap the attester instantly, so a stolen admin key forces worst-case settlement | fixed: a new attester activates only after one hour; pause stays instant |
| S4 | Medium | Signed prices are a free option: long validity, several live at once | fixed: 60 s lifetime; the program refuses a price issued more than 60 s before the chain clock |
| S5 | Medium | No security headers | fixed: CSP, frame denial, HSTS, nosniff, referrer and permissions policies; 0 CSP violations across 11 pages |
| S6 | Medium | Rate-limit client IP is fragile or spoofable; IPv6 not grouped; no length cap | fixed: `TRUSTED_PROXY`; Render's True-Client-IP checked against the live edge; IPv6 by /64 |
| S7 | Medium | Blink endpoints call RPC before any rate limit | fixed: Blink limits run before any chain read; per-deal metadata cache |
| S8 | Medium | /api/preview can drain the CoinGecko quota; no 429 backoff | fixed: a shared CoinGecko budget (previews at most 60%), cached previews, 429 backoff; one retry after a 429 is not counted against the budget |
| S9 | Medium | Attestation log grows without bound and stores raw bodies for every refusal | fixed: bodies stored once per hash, refusals pruned, refusal bodies budgeted per mint |
| S10 | Medium | Secret scanner skips .env.example for every rule; no rule for ATTESTER_SEED | fixed: `.env.example` scanned with placeholder allowances; `attester-seed` rule |
| S11 | Medium | Program and authority keypairs exist only in the build container | open: needs the project owner to copy the keys out of the build container (see below) |
| S12 | Low | Admin handover is one step | fixed: `set_config` proposes, `accept_admin` completes |
| S13 | Low | Program does not sanity-check attested liquidity and flags | fixed: liquidity floor, flag and pool-count consistency checked on chain |
| S14 | Low | Database connection has no TLS default or statement timeout | fixed: TLS for non-private hosts, 5 s statement timeout, pool of 5 |
| S15 | Low | issued_at comes from the server clock | fixed: `issued_at`, expiry and the active attester use the cluster clock |
| S16 | Low | Server modules not marked server-only | fixed: every server module imports `server-only` (one documented exception); enforced by a test |
| S17 | Low | A token whose symbol mimics USDC shows in the deal title without its mint | fixed: mint beside the symbol; warning for look-alike USDC, USDT or SOL |
| S18 | Low | Env schema accepts placeholder keys and misses path-embedded RPC keys | fixed: placeholders refused; keys in the browser RPC URL refused; localhost refused on a host |
| S19 | Low | CI actions not pinned; Solana installer unverified; no dependency audit | fixed: actions pinned by commit, Solana tarball checksum-pinned, npm and Rust advisory gates in CI |

## Performance

| ID | Finding | Status |
|---|---|---|
| P1 | Base58 decode cost grows with input length (see S1) | fixed (S1) |
| P2 | /api/deals and /api/bids scan every order, stampede on cache expiry, silently cap at 200 | fixed: RPC-side filters, shared reads, `truncated` flag |
| P3 | Landing and Pump Test pages ship the wallet stack | fixed: the wallet stack loads only under /app (landing JS 332 KB to 176 KB gzipped) |
| P4 | Deal pages re-render every second | fixed: countdowns tick in their own component |
| P5 | About 16 RSC prefetches per app page | open: not measured on the live site |
| P6 | Postgres limiter writes on every request and sweeps inline | fixed: no writes past the limit, background sweep, correct Retry-After |
| P7 | Database pool of 3 for about 5 sequential queries per attest | fixed: pool of 5 |
| P8 | In-memory stores never sweep | fixed: amortised O(1) cleanup |
| P9 | Preview re-fetches CoinGecko for the same token | fixed: previews cached 20 s per mint |
| P10 | Free hosting cold start and startup RPC calls | partly fixed: startup makes 2 RPC calls instead of 4 and retries; the free plan's cold start remains |

## Final review (15 Dec 2026)

An independent review of the merged fixes found no Critical or High issues. Its
Medium findings:

| ID | Sev | Finding | Status |
|---|---|---|---|
| F1 | Medium | Production CSP blocks `ws://localhost`, so the Android Mobile Wallet Adapter cannot reach the wallet app | fixed: `connect-src` allows `ws://localhost:*` in production (`app/next.config.ts`) |
| F2 | Medium | The take and fill pre-check measures a price's age with the device clock, so a clock a minute fast refuses every fresh price | fixed: age is measured from the signed `issued_at` plus local elapsed time (`attestationClock` in `app/src/lib/take.ts`); a test with the device clock an hour fast and an hour slow fails on the old code |
| F3 | Medium | `cancel_bid` reads the config account, so it fails between a program upgrade and `migrate_config` | open: needs a program change and redeploy. On devnet the config is already migrated, so cancelling works; upgrade and migrate in one step until fixed |
| F4 | Medium | One IP can request up to 60 Blink prices a minute across different deals | open, live mode only: in devnet fixture mode a price costs no CoinGecko call. In live mode the shared CoinGecko budget (`COINGECKO_CALLS_PER_MINUTE`) still caps total calls; lower `BLINK_PER_IP_PER_MINUTE` before mainnet |
| F5 | Medium | Verification compares the cluster-clock `issued_at` with the server-clock evaluation time, so a server clock more than 60 s off the cluster would fail genuine live settlements | open, live mode only: fixture-mode settlements skip this check. Before mainnet, evaluate at the cluster clock or log both times |

## Not fixed, and why

- **S11 (keys).** The devnet program keypair (`target/deploy/midpoint-keypair.json`)
  and the deployer and admin keys (`~/midpoint-keys`) exist only in the build
  container. Only the project owner can copy them somewhere safe. Until then, a
  lost container means the devnet program can no longer be upgraded (funds are
  unaffected: sellers and buyers can always cancel).
- **B22 (partly).** Versioned transactions with an address lookup table would
  shrink take and fill further; the current sizes leave about 100 bytes of room.
- **S8 (residue).** One retry after a CoinGecko 429 is not counted against the
  shared budget, so one evaluation can make one call beyond its allowance.
- **P5.** Next.js link prefetching was not measured on the live site.
- **P10 (residue).** Render's free plan sleeps after 15 idle minutes; the first
  request then takes about a minute. A paid plan removes this.
- **M13.** Mainnet is optional for the track and costs real SOL; the demo video
  is recorded by the project owner.

## Dependency advisories accepted

- npm: four moderate advisories (uuid, stream-json) under `@solana/web3.js`'s
  RPC client, in code paths Midpoint does not reach. CI fails on high or above.
- Rust: listed with reasons in `.cargo/audit.toml`; none is in the SBF program
  except crates whose affected code (AVX-512, host-only) is not compiled for it.
