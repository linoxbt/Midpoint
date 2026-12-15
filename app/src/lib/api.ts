/**
 * Typed calls to the app's own API routes. Bodies mirror
 * app/src/server/services/*; amounts arrive as decimal strings.
 */
import { apiUrl } from "./api-url";
import type { GuardReport } from "@midpoint/core/guards";

export interface ApiErrorBody {
  error: { code: string; message: string };
}

export interface Labelled {
  simulated: boolean;
  notice?: string;
}

export interface PreviewToken {
  mint: string;
  name: string | null;
  symbol: string | null;
  program: "spl-token" | "token-2022" | null;
  decimals: number | null;
  supply: string | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  extensions: number[];
  rulesOk: boolean;
  rulesCode: string | null;
  rulesMessage: string | null;
}

export interface PreviewBody extends Labelled {
  guardReport: GuardReport;
  token: PreviewToken;
}

export interface AttestArgsBody {
  priceUsdE18: string;
  liquidityUsdCents: string;
  poolCount: number;
  poolsHashHex: string;
  method: number;
  flags: number;
  windowSecs: number;
  issuedAt: string;
  expiresAt: string;
}

export interface AttestOkBody extends Labelled {
  messageB64: string;
  signatureB64: string;
  attesterPubkey: string;
  args: AttestArgsBody;
  guardReport: GuardReport;
  expiresAt: number;
  /** Seconds since the server signed this price: a repeat request within ~15 s gets the same one. Absent from older servers (treat as 0). */
  ageSecs?: number;
}

export interface AttestRejectedBody extends Labelled {
  rejected: true;
  guardReport: GuardReport;
}

export type QuoteSide =
  | {
      ok: true;
      inAmount: string;
      outAmount: string;
      priceImpact: string;
      venues: string[];
    }
  | { ok: false; error: string };

export interface QuoteBody {
  asOf: string;
  label: string;
  sell: QuoteSide;
  buy: QuoteSide | null;
}

export type ApiResult<T> = { ok: true; status: number; body: T } | { ok: false; status: number; error: ApiErrorBody["error"] };

async function call<T>(input: string, init?: RequestInit): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(apiUrl(input), { ...init, cache: "no-store" });
  } catch {
    return {
      ok: false,
      status: 0,
      error: {
        code: "Network",
        message: "could not reach the Midpoint server",
      },
    };
  }
  const body = (await res.json().catch(() => null)) as (T & Partial<ApiErrorBody>) | null;
  if (!body)
    return {
      ok: false,
      status: res.status,
      error: {
        code: "InvalidResponse",
        message: `server answered ${res.status}`,
      },
    };
  if (body.error) return { ok: false, status: res.status, error: body.error };
  return { ok: true, status: res.status, body };
}

/**
 * Which market a price check reads. Omitted: this deployment's own cluster
 * (simulated test data on devnet). "mainnet": a live evaluation of a mainnet
 * token from real CoinGecko data, never signed; 503 LiveUnavailable when the
 * deployment has no live data configured.
 */
export type PreviewNetwork = "mainnet";

export function previewUrl(mint: string, network?: PreviewNetwork): string {
  const q = new URLSearchParams({ mint });
  if (network) q.set("network", network);
  return `/api/preview?${q}`;
}

export function fetchPreview(mint: string, signal?: AbortSignal, network?: PreviewNetwork): Promise<ApiResult<PreviewBody>> {
  return call(previewUrl(mint, network), { signal });
}

export function quoteUrl(mint: string, amount: bigint, payment: bigint | null, network?: PreviewNetwork): string {
  const q = new URLSearchParams({ mint, amount: amount.toString() });
  if (payment !== null && payment > 0n) q.set("payment", payment.toString());
  if (network) q.set("network", network);
  return `/api/quote?${q}`;
}

export function fetchQuote(
  mint: string,
  amount: bigint,
  payment: bigint | null,
  signal?: AbortSignal,
  network?: PreviewNetwork,
): Promise<ApiResult<QuoteBody>> {
  return call(quoteUrl(mint, amount, payment, network), { signal });
}

/** 200 = signed, 422 = rejected by a guard (body carries the report). */
export function requestAttestation(deal: string): Promise<ApiResult<AttestOkBody | AttestRejectedBody>> {
  return call("/api/attest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deal }),
  });
}

export function isRejected(body: AttestOkBody | AttestRejectedBody): body is AttestRejectedBody {
  return "rejected" in body && body.rejected === true;
}

/** A signed attestation from the log (app/src/server/log.ts LoggedAttestation). */
export interface LoggedAttestationBody {
  deal: string;
  mint: string;
  mode: "live" | "fixture";
  report: GuardReport;
  issuedAt: string;
  expiresAt: string;
  messageHex: string;
  digestHex: string;
  signatureHex: string;
  attester: string;
  sourceHashes: { kind: "token" | "candles"; pool: string | null; url: string; sha256: string; fetchedAtMs: number }[];
  loggedAt: string;
}

export interface SourcesBody {
  digest: string;
  /** True when the responses are the recorded market with the token address rewritten (fixture mode). Absent from older servers. */
  simulated?: boolean;
  notice?: string;
  sources: { kind: "token" | "candles"; pool: string | null; url: string; sha256: string; fetchedAtMs: number; body: string }[];
}

export interface SecondPriceBody {
  mint: string;
  usdPrice: string;
  asOf: string;
  label: string;
}

function attestationUrl(digestHex: string): string {
  return `/api/attestations/${digestHex}`;
}

export function sourcesUrl(digestHex: string): string {
  return apiUrl(`/api/attestations/${digestHex}/sources`);
}

export function fetchAttestation(digestHex: string, signal?: AbortSignal): Promise<ApiResult<LoggedAttestationBody>> {
  return call(attestationUrl(digestHex), { signal });
}

export function fetchSources(digestHex: string, signal?: AbortSignal): Promise<ApiResult<SourcesBody>> {
  return call(sourcesUrl(digestHex), { signal });
}

export function fetchSecondPrice(mint: string, signal?: AbortSignal): Promise<ApiResult<SecondPriceBody>> {
  return call(`/api/price?mint=${encodeURIComponent(mint)}`, { signal });
}

/** GET /api/faucet: the devnet test-token faucet, when the deployment runs one. */
export interface FaucetInfo {
  enabled: boolean;
  mint: string;
  /** Test tokens per claim, as the server words it (a decimal string or number of whole tokens). */
  tokenAmount: string | number;
  /** Devnet SOL per claim, for fees. */
  sol: string | number;
  cooldownHours: number;
}

export function fetchFaucet(signal?: AbortSignal): Promise<ApiResult<FaucetInfo>> {
  return call("/api/faucet", { signal });
}

/**
 * POST /api/faucet: sends test tokens and a little devnet SOL to `wallet`. 200 confirmed, 202 sent but not yet
 * confirmed (`pending`); 429 when already claimed or busy, 503 when unavailable or empty, 502 when sending failed.
 */
export function claimFaucet(wallet: string): Promise<ApiResult<{ signature: string; pending?: boolean }>> {
  return call("/api/faucet", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet }),
  });
}

/** Whether to offer the faucet: only on devnet, and only when the server says it is on and names its mint. */
export function faucetOffered(
  cluster: string | undefined,
  info: ApiResult<FaucetInfo> | null,
): info is { ok: true; status: number; body: FaucetInfo } {
  return cluster === "devnet" && info !== null && info.ok && info.body.enabled === true && typeof info.body.mint === "string";
}
