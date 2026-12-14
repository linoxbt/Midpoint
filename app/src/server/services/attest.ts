/**
 * POST /api/attest: signs a reference price for one existing, open deal or bid.
 *
 * Everything the message binds comes from chain or server config, never from
 * the client: the client names an account, the server reads whether it is a
 * deal or a bid, its mint and created_at, evaluates the market, and signs only
 * an accepted result. The decision is logged before a signature is returned.
 * A bid is signed with the same 232-byte message, its own address in the deal
 * field; `fill_bid` rebuilds it the same way.
 *
 * Order of checks (cheap and local first, upstream last):
 *   400 bad body -> 429 per-IP limit -> cached outcome (15 s per deal)
 *   -> 503 config missing/paused/mismatched -> 404 no such deal
 *   -> 409 not open / expired -> evaluate -> 422 rejected | 200 signed.
 */
import { isBase58Pubkey } from "@midpoint/core/base58";
import { CLUSTER_INFO, type DeployCluster } from "@midpoint/core/clusters";
import { RATE_LIMITS } from "@midpoint/core/config";
import { type AttestationSigner, signAttestation } from "@midpoint/core/attest";
import { type EvaluateDeps, type EvaluationResult, evaluateLive } from "@midpoint/core/evaluate";
import { FIXTURE_LABEL, FIXTURE_MARKET } from "@midpoint/core/fixture-market";
import { bidPda, configPda, dealPda } from "@midpoint/core/pda";
import {
  type AccountData,
  BID_DISCRIMINATOR,
  type BidAccount,
  type ConfigAccount,
  type DealAccount,
  type DealStatus,
  decodeBid,
  decodeConfig,
  decodeDeal,
} from "@midpoint/core/solana";

import { ApiError, errorBody, errorResult, retryAfter, type ServiceResult } from "../http";
import type { KvStore, RateLimiter } from "../limits";
import { type AttestationLog, LogError } from "../log";

export interface AttestDeps {
  cluster: DeployCluster;
  programId: string;
  mode: "live" | "fixture";
  rpc: { getAccountInfo(address: string): Promise<AccountData | null> };
  /** Market data and guard 4 for the configured mode (fixture: the recorded market). */
  evaluator: EvaluateDeps;
  signer: AttestationSigner;
  log: AttestationLog;
  ipLimiter: RateLimiter;
  kv: KvStore;
  nowSecs: () => number;
  logError?: (e: unknown) => void;
}

interface AttestRequest {
  body: unknown;
  ip: string;
  /** The per-IP limiter key; Blink POSTs budget per IP and deal instead. */
  limitKey?: string;
}

const DEAL_WINDOW_MS = RATE_LIMITS.ATTEST_PER_DEAL_WINDOW_SECS * 1000;
/** Retry-After while another request for the same deal is still evaluating. */
const IN_PROGRESS_RETRY_SECS = 2;

const cacheKey = (deal: string) => `attest:result:${deal}`;
const lockKey = (deal: string) => `attest:lock:${deal}`;

/**
 * `{"deal": "<address>"}` or `{"bid": "<address>"}`; which one it is, the chain
 * decides. Exactly one of the two, and nothing else.
 */
export function parseAttestBody(body: unknown): string {
  const shape = 'body must be a JSON object: {"deal": "<deal address>"} or {"bid": "<bid address>"}';
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "InvalidRequest", shape);
  const rec = body as Record<string, unknown>;
  const keys = Object.keys(rec);
  const unknown = keys.find((k) => k !== "deal" && k !== "bid");
  if (unknown !== undefined) throw new ApiError(400, "InvalidRequest", `unknown field ${JSON.stringify(unknown)}; ${shape}`);
  if (keys.length !== 1) throw new ApiError(400, "InvalidRequest", shape);
  const address = rec.deal ?? rec.bid;
  if (typeof address !== "string" || !isBase58Pubkey(address)) {
    throw new ApiError(400, "InvalidRequest", "deal (or bid) must be a base58 account address");
  }
  return address;
}

export async function attest(deps: AttestDeps, req: AttestRequest): Promise<ServiceResult> {
  let deal: string;
  try {
    deal = parseAttestBody(req.body);
  } catch (e) {
    return errorResult(e, deps.logError);
  }

  const ip = await deps.ipLimiter.limit(req.limitKey ?? req.ip);
  if (!ip.ok) {
    return {
      status: 429,
      body: errorBody("RateLimited", `at most ${RATE_LIMITS.ATTEST_PER_IP_PER_MINUTE} attestation requests per minute`),
      headers: retryAfter(ip.retryAfterSecs),
    };
  }

  // Repeats within the window get the same outcome, accepted or rejected.
  const cached = await deps.kv.get(cacheKey(deal));
  if (cached) return withCacheHeader(JSON.parse(cached) as ServiceResult, "hit");

  if (!(await deps.kv.setIfAbsent(lockKey(deal), "1", DEAL_WINDOW_MS))) {
    const settled = await deps.kv.get(cacheKey(deal));
    if (settled) return withCacheHeader(JSON.parse(settled) as ServiceResult, "hit");
    return {
      status: 429,
      body: errorBody("AttestationInProgress", "an attestation for this deal is already being prepared"),
      headers: retryAfter(IN_PROGRESS_RETRY_SECS),
    };
  }

  let result: ServiceResult;
  try {
    result = await evaluateAndSign(deps, deal);
  } catch (e) {
    // Failures are not cached: release the deal so the next request can retry.
    await deps.kv.del(lockKey(deal)).catch(() => {});
    if (e instanceof LogError) {
      (deps.logError ?? console.error)(e);
      return { status: 503, body: errorBody("LogUnavailable", "the attestation log is unavailable; nothing was signed") };
    }
    return errorResult(e, deps.logError);
  }
  // Serialise once: the cached copy must be byte-identical to what was returned.
  const serialised = JSON.stringify(JSON.parse(toPlainJson(result)));
  await deps.kv.set(cacheKey(deal), serialised, DEAL_WINDOW_MS);
  return withCacheHeader(JSON.parse(serialised) as ServiceResult, "miss");
}

function withCacheHeader(result: ServiceResult, state: "hit" | "miss"): ServiceResult {
  return { ...result, headers: { ...result.headers, "x-midpoint-attestation-cache": state } };
}

function toPlainJson(result: ServiceResult): string {
  return JSON.stringify(result, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}

/** Reads config and deal, evaluates, logs, and signs. Throws ApiError for refusals. */
async function evaluateAndSign(deps: AttestDeps, deal: string): Promise<ServiceResult> {
  const cluster = CLUSTER_INFO[deps.cluster];
  const config = await readConfig(deps);
  if (config.paused) throw new ApiError(503, "Paused", "the program is paused; no prices are being signed");
  if (config.attester !== deps.signer.publicKey) {
    throw new ApiError(503, "SignerMismatch", "this server's signing key is not the program's configured attester");
  }
  if (config.usdcMint !== cluster.usdcMint) {
    throw new ApiError(503, "ConfigMismatch", "program config USDC mint does not match this cluster");
  }

  const account = await readOrder(deps, deal);
  const now = deps.nowSecs();
  if (account.status !== "Open") throw new ApiError(409, "DealNotOpen", `${account.kind} is ${account.status.toLowerCase()}`);
  if (BigInt(now) >= account.expiresAt) throw new ApiError(409, "DealExpired", `${account.kind} has expired`);

  // Fixture mode evaluates the recorded market at the time it was recorded;
  // the signature itself is still issued at the wall clock.
  const evalNow = deps.mode === "fixture" ? FIXTURE_MARKET.now : now;
  const evaluation: EvaluationResult = await evaluateLive(deps.evaluator, account.tokenMint, evalNow);
  const report = evaluation.report;
  const simulated = deps.mode === "fixture" ? { simulated: true, notice: FIXTURE_LABEL } : { simulated: false };

  if (report.decision !== "accepted") {
    await deps.log.record({
      deal,
      mint: account.tokenMint,
      mode: deps.mode,
      report,
      signed: null,
      attester: deps.signer.publicKey,
      sources: evaluation.sources,
    });
    return { status: 422, body: { rejected: true, guardReport: report, ...simulated } };
  }

  const signed = await signAttestation(
    evaluation,
    { genesisHash: cluster.genesisHash, programId: deps.programId, deal, tokenMint: account.tokenMint, createdAt: account.createdAt },
    deps.signer,
    now,
  );
  await deps.log.record({
    deal,
    mint: account.tokenMint,
    mode: deps.mode,
    report,
    signed: {
      issuedAt: signed.args.issuedAt,
      expiresAt: signed.args.expiresAt,
      messageHex: hex(signed.message),
      digestHex: hex(signed.digest),
      signatureHex: hex(signed.signature),
    },
    attester: signed.attesterPubkey,
    sources: evaluation.sources,
  });

  return {
    status: 200,
    body: {
      messageB64: Buffer.from(signed.message).toString("base64"),
      signatureB64: Buffer.from(signed.signature).toString("base64"),
      attesterPubkey: signed.attesterPubkey,
      args: {
        priceUsdE18: signed.args.priceUsdE18.toString(),
        liquidityUsdCents: signed.args.liquidityUsdCents.toString(),
        poolCount: signed.args.poolCount,
        poolsHashHex: hex(signed.args.poolsHash),
        method: signed.args.method,
        flags: signed.args.flags,
        windowSecs: signed.args.windowSecs,
        issuedAt: signed.args.issuedAt.toString(),
        expiresAt: signed.args.expiresAt.toString(),
      },
      guardReport: report,
      expiresAt: Number(signed.args.expiresAt),
      ...simulated,
    },
  };
}

async function readConfig(deps: AttestDeps): Promise<ConfigAccount> {
  const [address] = configPda(deps.programId);
  const account = await deps.rpc.getAccountInfo(address);
  if (!account || account.owner !== deps.programId) {
    throw new ApiError(503, "NotInitialized", "the program config has not been initialized");
  }
  return decodeConfig(account.data);
}

/** What signing needs from either side of the market. */
interface SignableOrder {
  kind: "deal" | "bid";
  tokenMint: string;
  createdAt: bigint;
  expiresAt: bigint;
  status: DealStatus;
}

/** Reads a deal or a bid (by its account discriminator), checked against its seeds. */
export async function readOrder(deps: Pick<AttestDeps, "rpc" | "programId">, address: string): Promise<SignableOrder> {
  const account = await deps.rpc.getAccountInfo(address);
  if (!account || account.owner !== deps.programId) throw new ApiError(404, "DealNotFound", "no Midpoint deal or bid at this address");
  const isBid = account.data.length >= 8 && BID_DISCRIMINATOR.every((b, i) => account.data[i] === b);
  if (!isBid) return { kind: "deal", ...(await readDeal(deps, address, account)) };
  let bid: BidAccount;
  try {
    bid = decodeBid(account.data);
  } catch {
    throw new ApiError(404, "DealNotFound", "this account is not a Midpoint bid");
  }
  if (bidPda(deps.programId, bid.buyer, bid.bidId)[0] !== address) {
    throw new ApiError(404, "DealNotFound", "bid address does not match its seeds");
  }
  return { kind: "bid", ...bid };
}

export async function readDeal(
  deps: Pick<AttestDeps, "rpc" | "programId">,
  deal: string,
  prefetched?: AccountData,
): Promise<DealAccount> {
  const account = prefetched ?? (await deps.rpc.getAccountInfo(deal));
  if (!account || account.owner !== deps.programId) throw new ApiError(404, "DealNotFound", "no Midpoint deal at this address");
  let decoded: DealAccount;
  try {
    decoded = decodeDeal(account.data);
  } catch {
    throw new ApiError(404, "DealNotFound", "this account is not a Midpoint deal");
  }
  // Owner and discriminator already pin it; the seeds check costs nothing more.
  if (dealPda(deps.programId, decoded.seller, decoded.dealId)[0] !== deal) {
    throw new ApiError(404, "DealNotFound", "deal address does not match its seeds");
  }
  return decoded;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
