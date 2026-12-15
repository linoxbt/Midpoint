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
import { CoinGeckoClient } from "./coingecko";
import { FIXTURE_BASE_URL } from "./evaluate";
import { RECORDED_CANDLES, RECORDED_TOKEN } from "./fixture-market-data";
import { type FetchLike, sha256Hex } from "./http";

export const FIXTURE_LABEL =
  "SIMULATED TEST DATA: devnet prices come from a recorded mainnet BONK market (2026-12-12), not from this token.";

export const FIXTURE_MARKET = {
  /** The mint the responses were recorded for. */
  recordedMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  /** The evaluation time the recording supports (scripts/guard_oracle.py NOW). */
  now: 1_797_090_960,
  /** The recorded response texts, byte for byte (fixture-market-data.ts, checked against the files by a test). */
  token: RECORDED_TOKEN,
  candles: RECORDED_CANDLES,
} as const;

/**
 * The label for every response body served in fixture mode, wherever it is shown or logged (S4): the bodies
 * are not what CoinGecko returned for the token; they are the recording with the BONK address replaced.
 */
export const FIXTURE_NOTICE = "SIMULATED: recorded mainnet BONK responses (12 Dec 2026) with the token address rewritten";

/** FIXTURE_NOTICE, naming the address the recording's BONK mint was rewritten to when it is given. */
export function fixtureNotice(mint?: string): string {
  if (mint === undefined || mint === FIXTURE_MARKET.recordedMint) return FIXTURE_NOTICE;
  return `${FIXTURE_NOTICE} (${FIXTURE_MARKET.recordedMint} replaced by ${mint})`;
}

/** File names of the recording in fixtures/bonk-market/, sorted bytewise: ohlcv-<pool>.json, then token.json. */
const RECORDING_FILES: readonly { file: string; text: string }[] = [
  ...Object.keys(RECORDED_CANDLES).map((pool) => ({ file: `ohlcv-${pool}.json`, text: RECORDED_CANDLES[pool]! })),
  { file: "token.json", text: RECORDED_TOKEN },
].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

/**
 * The original recording, before any rewrite. `files` holds the SHA-256 of each recorded response
 * (fixtures/bonk-market/<file>, byte for byte). `sha256` covers the whole recording: the SHA-256 of the
 * text `sha256sum` prints for those files in this order, one "<hex>  <file>\n" line each, i.e.
 *   cd packages/core/fixtures/bonk-market && sha256sum ohlcv-*.json token.json | sha256sum
 */
export const FIXTURE_RECORDING: {
  readonly recordedMint: string;
  readonly recordedOn: string;
  readonly files: readonly { readonly file: string; readonly sha256: string }[];
  readonly sha256: string;
} = (() => {
  const files = RECORDING_FILES.map(({ file, text }) => ({ file, sha256: sha256Hex(text) }));
  return {
    recordedMint: FIXTURE_MARKET.recordedMint,
    recordedOn: "2026-12-12",
    files,
    sha256: sha256Hex(files.map((f) => `${f.sha256}  ${f.file}\n`).join("")),
  };
})();

/**
 * For a body served in fixture mode for `mint`: the recorded file it was rewritten from and that file's
 * SHA-256, or null when undoing the rewrite does not give back a recorded response byte for byte.
 */
export function fixtureOriginal(text: string, mint: string): { file: string; sha256: string } | null {
  const original = text.replaceAll(mint, FIXTURE_MARKET.recordedMint);
  const found = RECORDING_FILES.find((f) => f.text === original);
  return found ? { file: found.file, sha256: sha256Hex(found.text) } : null;
}

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * A fetch that answers CoinGecko token and candle URLs from the recording,
 * with the recorded mint rewritten to the mint in the URL. Anything else is a 404.
 */
function fixtureFetch(): FetchLike {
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
