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

- Run 1, 08:03 UTC: all guards pass; the price signer would sign.
- Run 2, 08:13 UTC: the PumpSwap pool's close is 210.6% above its 30-minute
  estimate and the Meteora pool's 208.1%; both are excluded and guard 2
  refuses the token.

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

`app/test/replay.test.ts` asserts run 1 would sign and run 2 is refused by
guard 2, and that nothing reachable from the replay route or page can sign
(spec S13).
