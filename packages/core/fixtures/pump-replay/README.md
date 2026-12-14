# Pump Test recording

A real, timestamped price spike, replayed on the `/replay` page through the
price signer's guard code (spec: "Pump Test: historical replay"). Nothing here
is staged or simulated: every response is an unmodified upstream response.

**The event.** Punch (`NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump`), pool
Punch / SOL on PumpSwap (`A6KHMiFzn9AM7VKBtVP4fZNY9bCo2jP63R9dphaW1vrq`),
11 December 2026. The minute close went from $0.000710 at 08:12 UTC to
$0.001963 at 08:13 UTC, with about $185,000 traded in that minute, and kept
rising to $0.0038 by 08:18. Check it on
[GeckoTerminal](https://www.geckoterminal.com/solana/pools/A6KHMiFzn9AM7VKBtVP4fZNY9bCo2jP63R9dphaW1vrq).

Each run replays one minute as the live signer would have evaluated it the
moment that minute closed: the live price is the minute's close, and the
estimate uses the 30 completed minutes up to then, that minute included, each
minute's weight capped at 3 times the median minute volume. Nothing after the
evaluation moment is read.

- Run 1, the 08:03 minute (evaluated 08:04:00 UTC): all guards pass; the
  price signer would sign at $0.000625138 (two pools, $416,782.59 of
  reserves).
- Run 2, the 08:13 minute (evaluated 08:14:00 UTC): the PumpSwap pool's close
  is 173.0% above its 30-minute estimate and the Meteora pool's
  165.8%; both are excluded and guard 2 refuses the token. Without the
  weight cap, the spike minute's own volume would have dragged the estimate
  up and cut the PumpSwap gap to 53.4%.

Punch is a Token-2022 token with metadata extensions only, so the token rules
of the program's token2022 build apply (`token2022Build: true`).

`recording.json` holds:

- `event`: the token, the pool the spike happened in, the spike minute
  (`spikeAt`, run 2) and ten minutes earlier (`calmAt`, run 1), and the pool's
  GeckoTerminal chart link so anyone can check the spike independently.
- `responses`: every response the guard engine requested for the two runs,
  stored under the CoinGecko URL the app requests (`url`), with the URL
  actually fetched (`fetchedUrl`) and the retrieval time (`fetchedAtMs`). The
  replay serves them by exact URL match, so it gives the same answer every
  time and costs no API calls.
- `chart`: the spike pool's minute candles for the hour around the spike,
  drawn on the page. Not used by any evaluation.
- `mintAccount`: the mint's `getAccountInfo` response from mainnet, for the
  token rules (guard 4).
- `token2022Build`: which program build's token rules apply.

Source: CoinGecko's Pro API (`/onchain` endpoints), recorded with
`pnpm --filter @midpoint/scripts record-replay --source coingecko`. The file
holds responses only; the API key is sent in a request header and is never
stored.

Pool reserves, pool age and the mint account are the values at recording
time: CoinGecko has no history for them. Candles and prices are historical.
The page says so.

Re-record (writes this file and prints both outcomes):

    cd scripts
    pnpm record-replay --mint <mint> --pool <pool> --spike <unix> --out ../packages/core/fixtures/pump-replay/recording.json [--token2022]

`packages/core/test/pump-replay.test.ts` pins both runs' numbers;
`app/test/replay.test.ts` asserts run 1 would sign and run 2 is refused by
guard 2, and that nothing reachable from the replay route or page can sign
(spec S13).
