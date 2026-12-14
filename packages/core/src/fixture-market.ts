/**
 * Fixture mode: a recorded mainnet market standing in for CoinGecko on devnet.
 *
 * CoinGecko has no data for devnet test mints, so on devnet the price signer
 * prices every mint from one recorded market: BONK on 2026-12-12, the same
 * responses scripts/guard_oracle.py checks (fixtures/bonk-market/). The
 * recorded mint is replaced by the requested mint, so the guard pipeline runs
 * unchanged. Everything served from here is SIMULATED TEST DATA and must be
 * labelled so wherever it is shown. Mainnet refuses fixture mode (env schema).
 */
import ohlcvA from "../fixtures/bonk-market/ohlcv-31p1hptjhFo6ZD8oBqkfutNXQKGGPyi7YcEAfsyKW777.json" with { type: "json" };
import ohlcvB from "../fixtures/bonk-market/ohlcv-5Dp922oSaj9rdLHTxZzq1B7QV7KmwY7U7K1JNCRhc45J.json" with { type: "json" };
import ohlcvC from "../fixtures/bonk-market/ohlcv-5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9.json" with { type: "json" };
import token from "../fixtures/bonk-market/token.json" with { type: "json" };
import { CoinGeckoClient } from "./coingecko";
import { FIXTURE_BASE_URL } from "./evaluate";
import type { FetchLike } from "./http";

export const FIXTURE_LABEL =
  "SIMULATED TEST DATA: devnet prices come from a recorded mainnet BONK market (2026-12-12), not from this token.";

export const FIXTURE_MARKET = {
  /** The mint the responses were recorded for. */
  recordedMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  /** The evaluation time the recording supports (scripts/guard_oracle.py NOW). */
  now: 1_797_090_960,
  token: JSON.stringify(token),
  candles: {
    "31p1hptjhFo6ZD8oBqkfutNXQKGGPyi7YcEAfsyKW777": JSON.stringify(ohlcvA),
    "5Dp922oSaj9rdLHTxZzq1B7QV7KmwY7U7K1JNCRhc45J": JSON.stringify(ohlcvB),
    "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9": JSON.stringify(ohlcvC),
  } as Record<string, string>,
} as const;

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * A fetch that answers CoinGecko token and candle URLs from the recording,
 * with the recorded mint rewritten to the mint in the URL. Anything else is a 404.
 */
export function fixtureFetch(): FetchLike {
  return async (url) => {
    const tokenMint = /\/tokens\/([^/?]+)\?include=top_pools/.exec(url)?.[1];
    const candlePool = /\/pools\/([^/?]+)\/ohlcv\/minute/.exec(url)?.[1];
    const candleMint = /[?&]token=([^&]+)/.exec(url)?.[1];
    const mint = tokenMint ?? candleMint;
    let body: string | undefined;
    if (mint && BASE58_ADDRESS.test(mint)) {
      if (tokenMint) body = FIXTURE_MARKET.token;
      else if (candlePool) body = FIXTURE_MARKET.candles[candlePool];
      body = body?.replaceAll(FIXTURE_MARKET.recordedMint, mint);
    }
    return { status: body === undefined ? 404 : 200, text: async () => body ?? "{}" };
  };
}

/** A CoinGecko client that never touches the network: the recorded market only. */
export function fixtureCoinGecko(): CoinGeckoClient {
  return new CoinGeckoClient({ apiKey: "fixture-mode", baseUrl: FIXTURE_BASE_URL, fetch: fixtureFetch() });
}
