# Recorded BONK market (end-to-end)

A matched set of real, unmodified responses: the token snapshot with its top
pools and the 1-minute candles of every pool, fetched within two minutes of
each other on 2026-12-12 (unix 1797090845 to 1797090977, see
`recorded_at.txt`). Source: GeckoTerminal's public API, which serves the same
data and JSON:API format as CoinGecko's `/onchain` endpoints.

Two uses:

- **Tests.** `expected.json` is written by `scripts/guard_oracle.py`, an
  independent Python implementation of the guard pipeline using exact
  fractions, evaluated at unix 1797090960. `test/recorded-e2e.test.ts` runs
  the TypeScript pipeline on the same files and must match it exactly; CI
  checks the oracle output is current.
- **Devnet fixture mode.** `src/fixture-market.ts` bundles these responses
  and serves them for any devnet mint, labelled SIMULATED TEST DATA, because
  CoinGecko has no data for devnet test mints.

At that moment two pools qualified and the token passed every guard. The
third pool (`31p1…W777`, $148k reserves) traded in only one minute of the
30-minute window and was ineligible: a real example of the candle rule.
