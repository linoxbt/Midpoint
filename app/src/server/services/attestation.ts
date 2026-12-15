import "server-only";

/**
 * Read side of the attestation log, for the verification page.
 *
 *   GET /api/attestations/{digest}          the logged record (pools, guards, source hashes)
 *   GET /api/attestations/{digest}/sources  the raw CoinGecko responses, as a download
 *   GET /api/price?mint=                    Jupiter Price API v3, a labelled second source
 *
 * Nothing here is trusted by the page's checks: the record's pool list must
 * hash to the pools_hash inside the signed message, and the browser hashes
 * every downloaded body itself. Only accepted (signed) decisions are served,
 * looked up by the digest stored on the settled deal.
 */
import { isBase58Pubkey } from "@midpoint/core/base58";
import { type DeployCluster } from "@midpoint/core/clusters";
import { toDecimalString } from "@midpoint/core/decimal";
import type { JupiterClient } from "@midpoint/core/jupiter";

import { ApiError, errorBody, errorResult, retryAfter, type ServiceResult } from "../http";
import type { RateLimiter } from "../limits";
import { type AttestationLog, DIGEST_HEX } from "../log";
import { parseNetwork } from "./preview";

export const READ_PER_IP_PER_MINUTE = 60;

/**
 * Where fixture-mode source bodies come from (S4). Switch to the fixture
 * provenance notice exported by @midpoint/core once it exists, so the
 * wording lives in one place.
 */
export const FIXTURE_PROVENANCE_NOTICE =
  "SIMULATED TEST DATA: these upstream bodies are recorded mainnet CoinGecko responses for BONK (2026-12-12), " +
  "with BONK's token address rewritten to this token's address. They are not market data for this token.";

/** The label every record and source download carries: simulated (with the notice) or not. */
function provenance(mode: "live" | "fixture"): { simulated: true; notice: string } | { simulated: false } {
  return mode === "fixture" ? { simulated: true, notice: FIXTURE_PROVENANCE_NOTICE } : { simulated: false };
}
export const PRICE_LABEL = "Second source: Jupiter Price API v3. Shown for comparison only; settlement used the signed reference price.";

export interface AttestationReadDeps {
  log: Pick<AttestationLog, "findByDigest" | "sources">;
  limiter: RateLimiter;
  logError?: (e: unknown) => void;
}

export interface PriceDeps {
  cluster: DeployCluster;
  jupiter: Pick<JupiterClient, "prices">;
  limiter: RateLimiter;
  nowMs: () => number;
  logError?: (e: unknown) => void;
}

function digestParam(raw: string): string {
  const digest = raw.trim().toLowerCase();
  if (!DIGEST_HEX.test(digest)) throw new ApiError(400, "InvalidRequest", "digest must be 64 hex characters");
  return digest;
}

export async function limited(limiter: RateLimiter, key: string, perMinute: number): Promise<ServiceResult | null> {
  const limit = await limiter.limit(key);
  if (limit.ok) return null;
  return {
    status: 429,
    body: errorBody("RateLimited", `at most ${perMinute} requests per minute`),
    headers: retryAfter(limit.retryAfterSecs),
  };
}

/** Logged records never change once written, so they may be cached by browsers and CDNs. */
const IMMUTABLE = { "cache-control": "public, max-age=3600, immutable" };

export async function attestationRecord(deps: AttestationReadDeps, req: { digest: string; ip: string }): Promise<ServiceResult> {
  try {
    const digest = digestParam(req.digest);
    const blocked = await limited(deps.limiter, `read:${req.ip}`, READ_PER_IP_PER_MINUTE);
    if (blocked) return blocked;
    const record = await deps.log.findByDigest(digest);
    if (!record) throw new ApiError(404, "NotFound", "no signed attestation with this digest is in the log");
    // A record signed in fixture mode says so, and where its bodies came from.
    return { status: 200, body: { ...record, ...provenance(record.mode) }, headers: IMMUTABLE };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}

export async function attestationSources(deps: AttestationReadDeps, req: { digest: string; ip: string }): Promise<ServiceResult> {
  try {
    const digest = digestParam(req.digest);
    const blocked = await limited(deps.limiter, `read:${req.ip}`, READ_PER_IP_PER_MINUTE);
    if (blocked) return blocked;
    const record = await deps.log.findByDigest(digest);
    const sources = record ? await deps.log.sources(digest) : null;
    if (!record || !sources) throw new ApiError(404, "NotFound", "no signed attestation with this digest is in the log");
    return {
      status: 200,
      body: {
        digest,
        ...provenance(record.mode),
        note: "Raw upstream responses the price signer evaluated, unmodified. sha256 is over the exact body text.",
        sources: sources.map((s) => ({
          kind: s.kind,
          pool: s.pool,
          url: s.url,
          sha256: s.sha256,
          fetchedAtMs: s.fetchedAtMs,
          body: s.text,
        })),
      },
      headers: { ...IMMUTABLE, "content-disposition": `attachment; filename="midpoint-sources-${digest.slice(0, 16)}.json"` },
    };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}

/**
 * Jupiter's price for a mainnet token. On another cluster it is a 409,
 * unless the request says network=mainnet (the mint is a mainnet token,
 * whatever cluster this deployment signs for).
 */
export async function secondSourcePrice(
  deps: PriceDeps,
  req: { mint: string | null; ip: string; network?: string | null },
): Promise<ServiceResult> {
  try {
    const mint = req.mint?.trim() ?? "";
    if (!isBase58Pubkey(mint)) throw new ApiError(400, "InvalidRequest", "mint must be a base58 account address");
    const mainnet = parseNetwork(req.network) === "mainnet" || deps.cluster === "mainnet-beta";
    if (!mainnet) throw new ApiError(409, "PriceUnavailable", "Jupiter prices exist for mainnet tokens only");
    const blocked = await limited(deps.limiter, `price:${req.ip}`, READ_PER_IP_PER_MINUTE);
    if (blocked) return blocked;
    const price = (await deps.jupiter.prices([mint])).data.get(mint);
    if (!price) throw new ApiError(404, "PriceUnavailable", "Jupiter has no price for this token");
    return {
      status: 200,
      body: { mint, usdPrice: toDecimalString(price.usdPrice, 18), asOf: new Date(deps.nowMs()).toISOString(), label: PRICE_LABEL },
    };
  } catch (e) {
    return errorResult(e, deps.logError);
  }
}
