import "server-only";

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
 *   -> one RPC round trip for config, the order and the Clock sysvar
 *   -> 503 config missing/paused/mismatched -> 404 no such deal
 *   -> 409 not open / expired (by the cluster clock) -> evaluate
 *   -> 422 rejected | 200 signed, issued_at = the cluster clock.
 *
 * Store failures (rate limiter, cache, log) answer 503 with Retry-After. A
 * signature that was logged is returned even if caching it fails.
 */
import { randomBytes } from "node:crypto";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { CLUSTER_INFO, type DeployCluster } from "@midpoint/core/clusters";
import { RATE_LIMITS } from "@midpoint/core/config";
import { type AttestationSigner, signAttestation } from "@midpoint/core/attest";
import { type EvaluateDeps, type EvaluationResult, evaluateLive } from "@midpoint/core/evaluate";
import { FIXTURE_MARKET } from "@midpoint/core/fixture-market";
import { DEFAULT_TIMEOUT_MS } from "@midpoint/core/http";
import { bidPda, configPda, dealPda } from "@midpoint/core/pda";
import {
  type AccountData,
  activeAttester,
  BID_DISCRIMINATOR,
  type BidAccount,
  type ConfigAccount,
  type DealAccount,
  type DealStatus,
  decodeBid,
  decodeConfig,
  decodeDeal,
} from "@midpoint/core/solana";

import { ApiError, errorBody, errorResult, retryAfter, type ServiceResult, StoreError } from "../http";
import type { KvStore, RateLimiter } from "../limits";
import type { AttestationLog } from "../log";
import { logEvent, logServerError } from "../observe";
import { CLOCK_SYSVAR, clockUnixTimestamp, type MultiAccountReader } from "../rpc";
import { provenance } from "./provenance";

export interface AttestDeps {
  cluster: DeployCluster;
  programId: string;
  mode: "live" | "fixture";
  rpc: { getAccountInfo(address: string): Promise<AccountData | null> } & MultiAccountReader;
  /** Market data and guard 4 for the configured mode (fixture: the recorded market). */
  evaluator: EvaluateDeps;
  signer: AttestationSigner;
  log: AttestationLog;
  ipLimiter: RateLimiter;
  /** Per mint: refusals whose raw bodies are stored (spec S9); over it, hashes only. */
  refusalLimiter?: RateLimiter;
  kv: KvStore;
  /**
   * Wall clock, in seconds. Only measures elapsed time (how long ago a cached
   * outcome was issued, `ageSecs`); the market window, expiry and issued_at all
   * use the cluster clock read with the order.
   */
  nowSecs: () => number;
  /** The same wall clock in milliseconds, for a finer `ageSecs`; defaults to nowSecs() * 1000. */
  nowMs?: () => number;
  /** A random owner token for the per-order lock (tests pin it). */
  lockToken?: () => string;
  logError?: (e: unknown) => void;
}

interface AttestRequest {
  body: unknown;
  ip: string;
  /** The per-IP limiter key; Blink POSTs budget per IP and deal instead. */
  limitKey?: string;
}

const DEAL_WINDOW_MS = RATE_LIMITS.ATTEST_PER_DEAL_WINDOW_SECS * 1000;
/**
 * How long one evaluation may hold its deal: 100 s. At least the worst case
 * of one evaluation, so a second one can never start while the first still
 * runs: the RPC round trip and the mint read (10 s timeouts each, 20 s), the
 * token snapshot and the parallel candle calls (each a 10 s timeout plus one
 * bounded retry after a 429 of up to 5 s: 2 x 25 s = 50 s), the log write
 * (10 s) and 20 s of margin. The lock is released as soon as the outcome is
 * cached or the evaluation fails, and only by the request that holds it: it
 * carries a random owner token, and the release is a compare-and-delete, so
 * a request whose lock already expired can never release a later holder's.
 */
export const LOCK_TTL_MS = 2 * 10_000 + 2 * (2 * DEFAULT_TIMEOUT_MS + 5_000) + 10_000 + 20_000;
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
  const logError = deps.logError ?? logServerError;
  let deal: string;
  try {
    deal = parseAttestBody(req.body);
  } catch (e) {
    return errorResult(e, logError);
  }

  const token = (deps.lockToken ?? randomToken)();
  const release = () => deps.kv.delIfEquals(lockKey(deal), token).catch(() => false);
  try {
    const ip = await viaStore("limits", () => deps.ipLimiter.limit(req.limitKey ?? req.ip));
    if (!ip.ok) {
      return {
        status: 429,
        body: errorBody("RateLimited", `at most ${RATE_LIMITS.ATTEST_PER_IP_PER_MINUTE} attestation requests per minute`),
        headers: retryAfter(ip.retryAfterSecs),
      };
    }

    // Repeats within the window get the same outcome, accepted or rejected.
    const cached = await readCached(deps, deal);
    if (cached) return withCacheHeader(cached, "hit");

    if (!(await viaStore("kv", () => deps.kv.setIfAbsent(lockKey(deal), token, LOCK_TTL_MS)))) {
      const settled = await readCached(deps, deal);
      if (settled) return withCacheHeader(settled, "hit");
      return {
        status: 429,
        body: errorBody("AttestationInProgress", "an attestation for this deal is already being prepared"),
        headers: retryAfter(IN_PROGRESS_RETRY_SECS),
      };
    }
  } catch (e) {
    return errorResult(e, logError);
  }

  let result: ServiceResult;
  try {
    result = (await evaluateAndSign(deps, deal)).result;
  } catch (e) {
    // Failures are not cached: release the deal so the next request can retry.
    await release();
    return errorResult(e, logError);
  }
  // Serialise once: the cached copy must be byte-identical to what was returned.
  const entry: CachedOutcome = { ...(JSON.parse(toPlainJson(result)) as ServiceResult), issuedAtMs: wallMs(deps) };
  const serialised = JSON.stringify(entry);
  try {
    await deps.kv.set(cacheKey(deal), serialised, DEAL_WINDOW_MS);
  } catch (e) {
    // The decision is logged and, if accepted, signed: return it anyway. Repeats
    // re-evaluate (and may re-sign) until the store is back.
    logError(new StoreError("kv", `could not cache the attestation outcome for ${deal}; returned it uncached`, { cause: e }));
  }
  // The cached outcome now answers repeats; the lock has done its job.
  await release();
  return withCacheHeader(withAge(deps, JSON.parse(serialised) as CachedOutcome), "miss");
}

/** A cached outcome: the response, and when (wall clock, ms) it was issued. */
type CachedOutcome = ServiceResult & { issuedAtMs: number };

function wallMs(deps: Pick<AttestDeps, "nowSecs" | "nowMs">): number {
  return deps.nowMs ? deps.nowMs() : deps.nowSecs() * 1000;
}

function randomToken(): string {
  return randomBytes(16).toString("hex");
}

/**
 * The response for a cached outcome, its body carrying `ageSecs`: whole
 * seconds since the server issued it (0 when fresh, up to the 15 s window
 * when served from the cache). Error bodies are never cached.
 */
function withAge(deps: Pick<AttestDeps, "nowSecs" | "nowMs">, entry: CachedOutcome): ServiceResult {
  const { issuedAtMs, ...result } = entry;
  const ageSecs = Math.max(0, Math.floor((wallMs(deps) - issuedAtMs) / 1000));
  const body = result.body && typeof result.body === "object" ? { ...(result.body as Record<string, unknown>), ageSecs } : result.body;
  return { ...result, body };
}

/** Runs a store operation; any failure becomes a StoreError (503 with Retry-After). */
async function viaStore<T>(store: "limits" | "kv", op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (cause) {
    if (cause instanceof StoreError) throw cause;
    throw new StoreError(store, `${store === "kv" ? "short-lived store" : "rate limiter"} unavailable`, { cause });
  }
}

/** The cached outcome for a deal, with its age; a corrupt entry counts as a miss and is removed. */
async function readCached(deps: AttestDeps, deal: string): Promise<ServiceResult | null> {
  const raw = await viaStore("kv", () => deps.kv.get(cacheKey(deal)));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CachedOutcome;
    if (parsed && typeof parsed === "object" && typeof parsed.status === "number" && Number.isFinite(parsed.issuedAtMs)) {
      return withAge(deps, parsed);
    }
  } catch {
    // fall through
  }
  await deps.kv.del(cacheKey(deal)).catch(() => {});
  return null;
}

function withCacheHeader(result: ServiceResult, state: "hit" | "miss"): ServiceResult {
  return { ...result, headers: { ...result.headers, "x-midpoint-attestation-cache": state } };
}

function toPlainJson(result: ServiceResult): string {
  return JSON.stringify(result, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}

/** Refusals per mint per minute that keep their raw bodies in the log. */
export const REFUSAL_BODIES_PER_MINT_PER_MINUTE = 10;

/**
 * Whether this refusal's raw bodies go into the log. A flood of refusals for
 * one mint keeps its rows and hashes but not ~30 KB of bodies each; a store
 * failure here only costs the bodies, never the answer.
 */
async function refusalBodiesAllowed(deps: AttestDeps, mint: string): Promise<boolean> {
  if (!deps.refusalLimiter) return true;
  try {
    return (await deps.refusalLimiter.limit(mint)).ok;
  } catch (e) {
    (deps.logError ?? logServerError)(e);
    return false;
  }
}

/**
 * Reads config, deal and the cluster clock, evaluates, logs, and signs.
 * Throws ApiError for refusals. Returns the cluster time everything was
 * judged at alongside the result.
 */
export async function evaluateAndSign(deps: AttestDeps, deal: string): Promise<{ result: ServiceResult; clusterNow: number }> {
  const started = Date.now();
  const cluster = CLUSTER_INFO[deps.cluster];
  const [configAddress] = configPda(deps.programId);
  // One round trip: the config, the order and the cluster clock.
  const [configAccount, orderAccount, clock] = await deps.rpc.getMultipleAccounts([configAddress, deal, CLOCK_SYSVAR]);
  const config = decodeConfigAccount(deps, configAccount ?? null);
  if (config.paused) throw new ApiError(503, "Paused", "the program is paused; no prices are being signed");
  // The program checks expiry, issued_at and which attester is active against
  // the cluster clock, so the server does too.
  // Known limit (audit F-15, accepted): this is one RPC's view of the clock.
  // A lagging or dishonest RPC_URL could shift issued_at; the program still
  // checks issued_at and expires_at on its own clock (no more than a small
  // skew in its future, not too old, a bounded TTL), so the worst case is a
  // refused or shorter-lived price, never one that outlives those bounds.
  const now = clockUnixTimestamp(clock ?? null);
  if (activeAttester(config, now) !== deps.signer.publicKey) {
    throw new ApiError(503, "SignerMismatch", "this server's signing key is not the program's active attester");
  }
  if (config.usdcMint !== cluster.usdcMint) {
    throw new ApiError(503, "ConfigMismatch", "program config USDC mint does not match this cluster");
  }

  const account = await readOrder(deps, deal, orderAccount ?? null);
  if (account.status !== "Open") throw new ApiError(409, "DealNotOpen", `${account.kind} is ${account.status.toLowerCase()}`);
  if (BigInt(now) >= account.expiresAt) throw new ApiError(409, "DealExpired", `${account.kind} has expired`);

  // The market window is judged at the same cluster time issued_at is signed
  // with (B3), so a skewed server clock cannot widen or shift it; fixture
  // mode evaluates the recorded market at the time it was recorded.
  const evalNow = deps.mode === "fixture" ? FIXTURE_MARKET.now : now;
  let evaluation: EvaluationResult;
  try {
    evaluation = await evaluateLive(deps.evaluator, account.tokenMint, evalNow);
  } catch (e) {
    logEvent("warn", "guard_decision", {
      kind: account.kind,
      address: deal,
      mint: account.tokenMint,
      mode: deps.mode,
      decision: "aborted",
      latencyMs: Date.now() - started,
      ...abortDetail(e),
    });
    throw e;
  }
  const report = evaluation.report;
  const decided = (digest: string | null) =>
    logEvent("info", "guard_decision", {
      kind: account.kind,
      address: deal,
      mint: account.tokenMint,
      mode: deps.mode,
      decision: report.decision,
      reason: report.reason,
      code: report.code,
      failedGuards: Object.entries(report.guards)
        .filter(([, g]) => g.status === "fail")
        .map(([id]) => id),
      poolCount: report.poolCount,
      latencyMs: Date.now() - started,
      digest,
    });
  const simulated = provenance(deps.mode, account.tokenMint);

  if (report.decision !== "accepted") {
    await deps.log.record({
      deal,
      mint: account.tokenMint,
      mode: deps.mode,
      report,
      signed: null,
      attester: deps.signer.publicKey,
      sources: evaluation.sources,
      omitBodies: !(await refusalBodiesAllowed(deps, account.tokenMint)),
    });
    decided(null);
    return { clusterNow: now, result: { status: 422, body: { rejected: true, guardReport: report, ...simulated } } };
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
  decided(hex(signed.digest));

  const result: ServiceResult = {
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
  return { result, clusterNow: now };
}

function decodeConfigAccount(deps: Pick<AttestDeps, "programId">, account: AccountData | null): ConfigAccount {
  if (!account || account.owner !== deps.programId) {
    throw new ApiError(503, "NotInitialized", "the program config has not been initialized");
  }
  try {
    return decodeConfig(account.data);
  } catch {
    throw new ApiError(503, "ConfigInvalid", "the program config account could not be decoded; nothing was signed");
  }
}

/** What a malformed or failed upstream response is logged with: never the body, only its hash. */
function abortDetail(e: unknown): Record<string, unknown> {
  const err = e as { name?: unknown; code?: unknown; status?: unknown; bodySha256?: unknown; message?: unknown };
  return {
    errorName: typeof err?.name === "string" ? err.name : "Error",
    errorCode: typeof err?.code === "string" ? err.code : null,
    upstreamStatus: typeof err?.status === "number" ? err.status : null,
    bodySha256: typeof err?.bodySha256 === "string" ? err.bodySha256 : null,
  };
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
export async function readOrder(
  deps: Pick<AttestDeps, "rpc" | "programId">,
  address: string,
  prefetched?: AccountData | null,
): Promise<SignableOrder> {
  const account = prefetched === undefined ? await deps.rpc.getAccountInfo(address) : prefetched;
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

/** Reads a deal, checked against its seeds; `prefetched` (null: no account) skips the read. */
export async function readDeal(
  deps: Pick<AttestDeps, "rpc" | "programId">,
  deal: string,
  prefetched?: AccountData | null,
): Promise<DealAccount> {
  const account = prefetched === undefined ? await deps.rpc.getAccountInfo(deal) : prefetched;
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
