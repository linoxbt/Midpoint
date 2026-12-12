/**
 * Historical replay from a recording.
 *
 * A recording holds the exact upstream responses one replay needs: the token
 * snapshot, the minute candles for each replay time, and the mint account. It
 * is written by scripts/src/record-replay.ts. Each response is stored under the
 * CoinGecko URL the app requests, so the unchanged CoinGecko client and guard
 * pipeline run on it, and a replay gives the same answer every time.
 *
 * Like evaluate.ts, this module never signs and must not import attest.ts or
 * any signing library (spec S13).
 */
import { CLUSTER_INFO } from "./clusters";
import { CoinGeckoClient, COINGECKO_PRO_BASE } from "./coingecko";
import type { FetchLike } from "./http";
import { type AccountData, base64ToBytes, checkMintRules, type MintCheck, type MintRuleOptions } from "./solana";

export const REPLAY_RECORDING_VERSION = 1;

export interface RecordedResponse {
  /** The CoinGecko URL the app requests; responses are served by exact match. */
  url: string;
  /** The URL actually fetched when recording. */
  fetchedUrl: string;
  fetchedAtMs: number;
  text: string;
}

/** The recorded price spike and the two replay times. */
export interface ReplayEvent {
  symbol: string | null;
  name: string | null;
  /** The pool the spike happened in. */
  pool: string;
  poolName: string | null;
  dex: string | null;
  /** Unix seconds: the start of the spike candle. Replay run 2 ("refused"). */
  spikeAt: number;
  /** Unix seconds: 10 minutes before the spike. Replay run 1 ("would sign"). */
  calmAt: number;
  /** The pool's GeckoTerminal chart, so anyone can check the spike independently. */
  chartLink: string;
}

export interface ReplayRecording {
  version: number;
  source: string;
  mint: string;
  /**
   * Which program build's token rules apply: the classic-SPL build, or the
   * token2022 build that also accepts Token-2022 mints with metadata only.
   */
  token2022Build: boolean;
  event: ReplayEvent;
  /** The raw getAccountInfo JSON-RPC response for the mint. */
  mintAccount: { text: string; fetchedAtMs: number };
  /** What the guard engine requested, served by exact URL. */
  responses: RecordedResponse[];
  /** The spike pool's candles for the hour around the spike, for the chart only. */
  chart: RecordedResponse;
}

/** Chart span: CHART_BEFORE_SECS before the spike to CHART_AFTER_SECS after it. */
export const CHART_BEFORE_SECS = 35 * 60;
export const CHART_AFTER_SECS = 25 * 60;
/** Run 1 is this long before the spike. */
export const CALM_OFFSET_SECS = 10 * 60;

/** Mainnet token rules for a replay under the given program build. */
export function replayMintRules(token2022Build: boolean): MintRuleOptions {
  return { usdcMint: CLUSTER_INFO["mainnet-beta"].usdcMint, token2022Enabled: token2022Build };
}

/** Parses a recorded getAccountInfo response (base64 encoding). */
export function parseRecordedAccount(text: string): AccountData | null {
  const body = JSON.parse(text) as {
    result?: { value: { owner: string; lamports: number; executable: boolean; data: [string, string] } | null };
  };
  if (!body.result) throw new RangeError("recorded mint account is not a getAccountInfo result");
  const v = body.result.value;
  if (!v) return null;
  if (v.data[1] !== "base64") throw new RangeError("recorded mint account is not base64 encoded");
  return { owner: v.owner, lamports: BigInt(v.lamports), executable: v.executable, data: base64ToBytes(v.data[0]) };
}

/** Guard 4 on the recorded mint account. */
export function recordedMintCheck(rec: Pick<ReplayRecording, "mint" | "mintAccount" | "token2022Build">): MintCheck {
  return checkMintRules(rec.mint, parseRecordedAccount(rec.mintAccount.text), replayMintRules(rec.token2022Build));
}

/** A fetch that answers only the recorded URLs; anything else is a 404. */
export function replayFetch(rec: Pick<ReplayRecording, "responses">): FetchLike {
  const byUrl = new Map(rec.responses.map((r) => [r.url, r.text]));
  return async (url) => {
    const text = byUrl.get(url);
    return { status: text === undefined ? 404 : 200, text: async () => text ?? "{}" };
  };
}

/** A CoinGecko client that serves the recording and never touches the network. */
export function replayCoinGecko(rec: Pick<ReplayRecording, "responses">): CoinGeckoClient {
  return new CoinGeckoClient({ apiKey: "replay-recording", baseUrl: COINGECKO_PRO_BASE, fetch: replayFetch(rec) });
}
