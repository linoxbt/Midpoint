# Audit status

Findings from the full audit of commit `a41ae58` (14 Dec 2026), and what became of each.
Severity: High, Medium, Low. Status: open, fixed (with how it was verified), or
accepted (with the reason it stays).

## Missing or incomplete

| ID | Sev | Finding | Status |
|---|---|---|---|
| M1 | High | README example settlement no longer verifies (signed by the old devnet attester) | open |
| M2 | High | Four security constraints in the program have no test that fails when they are removed | open |
| M3 | Medium | Filled buy requests have no verification panel, guard report or CoinGecko credit | open |
| M4 | Medium | Verification ignores token delivery, its hash check is circular, guard values are not recomputed, skipped steps count as passed | open |
| M5 | Medium | No structured decision logs or error reporting | open |
| M6 | Medium | Deal and buy-request pages never refresh the price preview | open |
| M7 | Low | Pump Test runs stacked, spec says side by side | open |
| M8 | Low | No way to create a second deal or buy request without reloading | open |
| M9 | Low | Program test gaps: fill_bid P15-P18, Token-2022 bids and cancel, more Token-2022 extensions, no bid golden vector | open |
| M10 | Low | Docs drift from the code | open |
| M11 | Low | Landing header has a Pump Test link next to Launch app | open |
| M12 | Low | Dead and duplicated code | open |
| M13 | Low | No mainnet deploy or demo video | open |

## Bugs

| ID | Sev | Finding | Status |
|---|---|---|---|
| B1 | High | Cancel fails if the seller's token account or the buyer's USDC account was closed | open |
| B2 | Medium | Sell and Buy forms keep the previous token's terms after the mint field changes | open |
| B3 | Medium | RPC errors shown as a zero balance, which disables submit | open |
| B4 | Medium | Store failures in /api/attest return a bare 500; a failed cache write loses the signature | open |
| B5 | Medium | 25 spam transactions hide a settlement from verification | open |
| B6 | Medium | deploy-devnet.sh re-checks a stale attester key, has no genesis guard, inherits RPC_URL | open |
| B7 | Medium | README key-rotation runbook contradicts the startup check | open |
| B8 | Low | Expiry has no minimum and accepts hex and exponent input | open |
| B9 | Low | Verification can report "no take transaction" right after a take | open |
| B10 | Low | Drawer leaves the page unscrollable after a resize; back/forward does not close it | open |
| B11 | Low | Per-deal lock shorter than the worst-case evaluation; a duplicate digest gives a false 503 | open |
| B12 | Low | USDC amounts truncated to cents | open |
| B13 | Low | Token check shows "None" for data it never read | open |
| B14 | Low | Deal and buy-request wording mixed; Overview opens /b/ links at /d/ | open |
| B15 | Low | Startup exits on a transient RPC or database error | open |
| B16 | Low | Reduced motion leaves animation delays in place | open |
| B17 | Low | A plain `anchor build` produces a localnet binary | open |
| B18 | Low | Program accepts an attestation that expires before it was issued | open |
| B19 | Low | Program accepts the all-zero address as a named counterparty | open |
| B20 | Low | Fixture guard reports say mode "live" | open |
| B21 | Low | /d/notanaddress returns 200; stale errors after wallet switch; no double-submit guard; wallet errors swallowed | open |
| B22 | Low | Fill transaction close to the 1,232-byte limit | open |

## Security

| ID | Sev | Finding | Status |
|---|---|---|---|
| S1 | High | Base58 decoding is super-linear, runs before rate limits, and two routes read unbounded bodies: one request freezes the server | open |
| S2 | High | Price estimate includes the unfinished current candle and lets one high-volume candle dominate | open |
| S3 | Medium | Admin can swap the attester instantly, so a stolen admin key forces worst-case settlement | open |
| S4 | Medium | Signed prices are a free option: long validity, several live at once | open |
| S5 | Medium | No security headers | open |
| S6 | Medium | Rate-limit client IP is fragile or spoofable; IPv6 not grouped; no length cap | open |
| S7 | Medium | Blink endpoints call RPC before any rate limit | open |
| S8 | Medium | /api/preview can drain the CoinGecko quota; no 429 backoff | open |
| S9 | Medium | Attestation log grows without bound and stores raw bodies for every refusal | open |
| S10 | Medium | Secret scanner skips .env.example for every rule; no rule for ATTESTER_SEED | open |
| S11 | Medium | Program and authority keypairs exist only in the build container | open |
| S12 | Low | Admin handover is one step | open |
| S13 | Low | Program does not sanity-check attested liquidity and flags | open |
| S14 | Low | Database connection has no TLS default or statement timeout | open |
| S15 | Low | issued_at comes from the server clock | open |
| S16 | Low | Server modules not marked server-only | open |
| S17 | Low | A token whose symbol mimics USDC shows in the deal title without its mint | open |
| S18 | Low | Env schema accepts placeholder keys and misses path-embedded RPC keys | open |
| S19 | Low | CI actions not pinned; Solana installer unverified; no dependency audit | open |

## Performance

| ID | Finding | Status |
|---|---|---|
| P1 | Base58 decode cost grows with input length (see S1) | open |
| P2 | /api/deals and /api/bids scan every order, stampede on cache expiry, silently cap at 200 | open |
| P3 | Landing and Pump Test pages ship the wallet stack | open |
| P4 | Deal pages re-render every second | open |
| P5 | About 16 RSC prefetches per app page | open |
| P6 | Postgres limiter writes on every request and sweeps inline | open |
| P7 | Database pool of 3 for about 5 sequential queries per attest | open |
| P8 | In-memory stores never sweep | open |
| P9 | Preview re-fetches CoinGecko for the same token | open |
| P10 | Free hosting cold start and startup RPC calls | open |
