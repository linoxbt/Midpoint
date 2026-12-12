# Recorded responses

Real API responses, saved unmodified to test the parsers against the exact
shapes and number formats the services send. Recorded 2026-12-12 15:40 UTC
(unix 1797090042).

| File | Request |
| --- | --- |
| `token-bonk.json` | `GET /networks/solana/tokens/DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263?include=top_pools` |
| `ohlcv-bonk-orca.json` | `GET /networks/solana/pools/5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9/ohlcv/minute?aggregate=1&limit=40&currency=usd&token=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263` |
| `jup-quote-bonk.json` | `GET https://api.jup.ag/swap/v1/quote?inputMint=DezX…B263&outputMint=EPjF…Dt1v&amount=100000000000000&slippageBps=50` |
| `jup-price-bonk.json` | `GET https://api.jup.ag/price/v3?ids=DezX…B263` |

The two CoinGecko-shaped files come from GeckoTerminal's public API
(`https://api.geckoterminal.com/api/v2`), which serves the same onchain data
and JSON:API format as CoinGecko's `/onchain` endpoints; no API key was
available when they were recorded. Re-record from
`https://pro-api.coingecko.com/api/v3/onchain/...` once the Analyst key is set.

The guard suites (S1–S14) use synthetic fixtures built in `test/builders.ts`;
their test names carry the label SIMULATED TEST DATA.
