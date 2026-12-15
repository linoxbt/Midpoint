import "server-only";

/**
 * Solana Actions (Blinks) for a deal:
 *
 *   GET     /api/actions/deal/{deal}   title, icon, description and a "Take deal" action
 *   POST    /api/actions/deal/{deal}   { account } -> a fresh attestation and the take transaction
 *   OPTIONS /api/actions/deal/{deal}   CORS preflight
 *
 * The POST builds exactly the transaction the deal page sends: compute
 * budget, idempotent ATA creation, Ed25519 verify, take. The attestation comes
 * from the same service as POST /api/attest (same rate limits, same log), and
 * the result is checked with the same planTake the browser uses, so a Blink
 * can never ask a wallet to sign a take the program would reject for a reason
 * known in advance.
 */
import { createActionHeaders, type ActionError, type ActionGetResponse, type ActionPostResponse } from "@solana/actions";
import { PublicKey, Transaction } from "@solana/web3.js";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { CLUSTER_INFO, type DeployCluster } from "@midpoint/core/clusters";
import type { DealAccount, SolanaRpc } from "@midpoint/core/solana";

import { AmountError, formatBps, formatUnits, formatUsdc, parseUnits } from "@/lib/amounts";
import { actionUrl } from "@/lib/blink";
import type { AttestOkBody, AttestRejectedBody } from "@/lib/api";
import { planTake, TakeCheckError } from "@/lib/take";
import { toWeb3 } from "@/lib/tx";

import { ApiError, errorResult, type ServiceResult } from "../http";
import type { RateLimiter } from "../limits";
import { CLOCK_SYSVAR, clockUnixTimestamp } from "../rpc";
import { attest, type AttestDeps, readDeal } from "./attest";
import { limited } from "./attestation";

/** Solana Actions spec version these endpoints implement. */
export const ACTION_VERSION = "2.4";

export interface ActionDeps {
  cluster: DeployCluster;
  programId: string;
  appUrl: string;
  /** The attestation service; its RPC also reads each deal with the cluster clock. */
  attest: AttestDeps;
  rpc: Pick<SolanaRpc, "getLatestBlockhash">;
  /** Per IP, before any RPC read: BLINK_PER_IP_PER_MINUTE. */
  limiter: RateLimiter;
  /** How long a deal read for GET metadata is reused, in milliseconds. */
  cacheMs?: number;
  logError?: (e: unknown) => void;
}

/**
 * Per IP per minute, GET (on a cache miss) and POST together. Higher than
 * /api/attest's limit because Blink clients (dial.to, wallets) call from
 * shared server IPs; POST's attestation is then budgeted per IP and deal.
 */
export const BLINK_PER_IP_PER_MINUTE = 60;
const DEAL_CACHE_MS = 10_000;
const DEAL_CACHE_MAX = 1_000;

/**
 * Deal reads for GET metadata. Each requester that misses passes its own IP
 * limit first; the first one through starts the RPC read and concurrent
 * requesters join it, so a burst for one deal costs one read. Only a settled
 * or cancelled deal is reused after its read finishes (it can never change
 * again); an open deal is read afresh, so a Blink never offers a deal that
 * was just taken or cancelled.
 */
const dealReads = new Map<string, { at: number; read: Promise<DealRead> | null }>();

/** A deal and the cluster time (Clock sysvar) it was read at, from one round trip. */
interface DealRead {
  deal: DealAccount;
  clusterNow: number;
}

/**
 * Reads the deal and the Clock sysvar together: whether it has expired is
 * judged on the cluster clock, as the program judges it (B3), never on this
 * server's wall clock.
 */
async function readDealWithClock(deps: ActionDeps, address: string): Promise<DealRead> {
  const [account, clock] = await deps.attest.rpc.getMultipleAccounts([address, CLOCK_SYSVAR]);
  const deal = await readDeal(deps.attest, address, account ?? null);
  return { deal, clusterNow: clockUnixTimestamp(clock ?? null) };
}

/** For tests: forget cached deal reads. */
export function resetActionCache(): void {
  dealReads.clear();
}

async function cachedDeal(deps: ActionDeps, deal: string, ip: string): Promise<DealRead> {
  const key = `${deps.programId}:${deal}`;
  const ttl = deps.cacheMs ?? DEAL_CACHE_MS;
  const now = Date.now();
  let entry = dealReads.get(key);
  if (entry?.read && now - entry.at < ttl) return entry.read;
  if (!entry || now - entry.at >= ttl) {
    entry = { at: now, read: null };
    dealReads.set(key, entry);
    if (dealReads.size > DEAL_CACHE_MAX) {
      for (const [k, v] of dealReads) if (dealReads.size > DEAL_CACHE_MAX || now - v.at >= ttl) dealReads.delete(k);
    }
  }
  const blocked = await limited(deps.limiter, ip, BLINK_PER_IP_PER_MINUTE);
  if (blocked) throw new ApiError(blocked.status, "RateLimited", `at most ${BLINK_PER_IP_PER_MINUTE} Blink requests per minute`, blocked.headers);
  if (!entry.read) {
    const read = readDealWithClock(deps, deal);
    entry.read = read;
    read.then(
      (d) => {
        if (d.deal.status === "Open" && dealReads.get(key)?.read === read) dealReads.delete(key);
      },
      () => {
        if (dealReads.get(key)?.read === read) dealReads.delete(key);
      },
    );
  }
  return entry.read;
}

/** The methods these endpoints answer; @solana/actions also advertises PUT, which has no handler here. */
export const ACTION_METHODS = "GET,POST,OPTIONS";

/** Headers for every Actions response: CORS from @solana/actions, plus version and chain. */
export function actionHeaders(cluster: DeployCluster): Record<string, string> {
  const headers = createActionHeaders({ chainId: cluster === "mainnet-beta" ? "mainnet" : "devnet", actionVersion: ACTION_VERSION }) as Record<
    string,
    string
  >;
  // Replace, whatever the library spells the header as.
  for (const name of Object.keys(headers)) if (name.toLowerCase() === "access-control-allow-methods") delete headers[name];
  headers["Access-Control-Allow-Methods"] = ACTION_METHODS;
  return headers;
}

/**
 * The same headers from the raw environment, so a response still carries CORS
 * when the validated server context cannot be built.
 */
export function actionHeadersFromEnv(): Record<string, string> {
  return actionHeaders(process.env.SOLANA_CLUSTER === "mainnet-beta" ? "mainnet-beta" : "devnet");
}

/** Any error result in the spec's ActionError shape: { message }. */
export function actionErrorFrom(result: ServiceResult): ServiceResult {
  return asActionError(result, {});
}

function shorten(v: string): string {
  return `${v.slice(0, 4)}…${v.slice(-4)}`;
}

function actionError(status: number, message: string, headers: Record<string, string>): ServiceResult {
  const body: ActionError = { message };
  return { status, body, headers };
}

/** Maps a failure to the spec's ActionError body, keeping the status. */
function asActionError(result: ServiceResult, headers: Record<string, string>): ServiceResult {
  const err = (result.body as { error?: { message?: string } } | null)?.error;
  return actionError(result.status, err?.message ?? "the action failed", { ...result.headers, ...headers });
}

export async function actionGet(deps: ActionDeps, req: { deal: string; ip: string }): Promise<ServiceResult> {
  const headers = actionHeaders(deps.cluster);
  try {
    if (!isBase58Pubkey(req.deal)) throw new ApiError(400, "InvalidRequest", "deal must be a base58 account address");
    const { deal, clusterNow } = await cachedDeal(deps, req.deal, req.ip);
    const amount = formatUnits(deal.tokenAmount, deal.tokenDecimals);
    const body: ActionGetResponse = {
      type: "action",
      icon: `${deps.appUrl}/blink-icon.png`,
      title: `Midpoint deal: ${amount} of ${shorten(deal.tokenMint)}`,
      description: describe(deal, deps.cluster),
      label: "Take deal",
      links: {
        actions: [
          {
            type: "transaction",
            label: "Take deal",
            href: `${actionUrl(deps.appUrl, req.deal)}?maxPayment={maxPayment}`,
            parameters: [
              {
                type: "number",
                name: "maxPayment",
                label: "Most you will pay, in USDC",
                required: true,
                min: 0.000001,
              },
            ],
          },
        ],
      },
    };
    const closed = closedReason(deal, clusterNow);
    if (closed) {
      body.disabled = true;
      body.error = { message: closed };
    } else if (deal.allowedBuyer !== null) {
      // A Blink is shared publicly; a reserved deal is taken on Midpoint by its named buyer.
      const label = `Reserved for ${shorten(deal.allowedBuyer)}`;
      body.disabled = true;
      body.label = label;
      body.links!.actions[0]!.label = label;
      body.error = {
        message: `This deal is reserved for ${shorten(deal.allowedBuyer)}. The named buyer can take it on Midpoint.`,
      };
    }
    return { status: 200, body, headers };
  } catch (e) {
    return asActionError(errorResult(e, deps.logError), headers);
  }
}

function describe(deal: DealAccount, cluster: DeployCluster): string {
  const parts = [
    `${formatUnits(deal.tokenAmount, deal.tokenDecimals)} tokens of ${deal.tokenMint} at ${formatBps(deal.discountBps)} below Midpoint's reference price, signed when you take it.`,
    `The seller accepts at least ${formatUsdc(deal.minProceedsUsdc)}; you set the most you will pay.`,
    "Tokens and USDC move in one transaction, or nothing moves.",
  ];
  if (deal.allowedBuyer) parts.push(`Reserved for ${shorten(deal.allowedBuyer)}.`);
  if (cluster !== "mainnet-beta") parts.push(`On ${cluster}, prices are SIMULATED TEST DATA.`);
  return parts.join(" ");
}

function closedReason(deal: DealAccount, now: number): string | null {
  if (deal.status === "Settled") return "This deal has already been taken.";
  if (deal.status === "Cancelled") return "The seller cancelled this deal.";
  if (BigInt(now) >= deal.expiresAt) return "This deal has expired.";
  return null;
}

export async function actionPost(
  deps: ActionDeps,
  req: { deal: string; body: unknown; maxPayment: string | null; ip: string },
): Promise<ServiceResult> {
  const headers = actionHeaders(deps.cluster);
  try {
    if (!isBase58Pubkey(req.deal)) throw new ApiError(400, "InvalidRequest", "deal must be a base58 account address");
    // ActionPostRequest (spec 2.4) has account, data, signature and type, and
    // clients may send more; only `account` is read, so other fields are ignored.
    const fields = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
    const account = fields?.account;
    if (typeof account !== "string" || !isBase58Pubkey(account)) {
      throw new ApiError(400, "InvalidRequest", "account must be the base58 address of the wallet that will sign");
    }
    let maxPayment: bigint;
    try {
      maxPayment = parseUnits(req.maxPayment ?? "", 6);
    } catch (e) {
      throw new ApiError(400, "InvalidRequest", `maximum payment: ${e instanceof AmountError ? e.message : "enter a USDC amount"}`);
    }

    // Rate limited before any RPC read; then cheap refusals, before a price is evaluated and signed.
    const blocked = await limited(deps.limiter, req.ip, BLINK_PER_IP_PER_MINUTE);
    if (blocked) return asActionError(blocked, headers);
    const { deal, clusterNow } = await readDealWithClock(deps, req.deal);
    const closed = closedReason(deal, clusterNow);
    if (closed) throw new ApiError(409, "DealNotOpen", closed);
    if (deal.allowedBuyer !== null && deal.allowedBuyer !== account) {
      throw new ApiError(403, "BuyerNotAllowed", "This deal is reserved for another buyer.");
    }
    if (account === deal.seller) throw new ApiError(403, "BuyerNotAllowed", "The seller cannot take their own deal.");

    // Blink clients share server IPs: the attestation budget is per IP and deal,
    // so one busy deal behind a proxy does not lock out every other deal.
    const signed = await attest(deps.attest, { body: { deal: req.deal }, ip: req.ip, limitKey: `blink:${req.ip}:${req.deal}` });
    if (signed.status === 422) {
      const report = (signed.body as AttestRejectedBody).guardReport;
      return actionError(422, `Midpoint refused to sign a price: ${report.message}`, headers);
    }
    if (signed.status !== 200) return asActionError(signed, headers);
    const attestation = signed.body as AttestOkBody & { ageSecs?: number };
    // "Now" on the cluster clock: the signed issued_at (cluster time) plus how
    // long ago it was issued, never this server's wall clock (B3).
    const clusterNowAtTake = Number(attestation.args.issuedAt) + (attestation.ageSecs ?? 0);

    const plan = planTake({
      attestation,
      deal,
      dealAddress: req.deal,
      buyer: account,
      programId: deps.programId,
      cluster: CLUSTER_INFO[deps.cluster],
      maxPaymentUsdc: maxPayment,
      nowSecs: clusterNowAtTake,
      // The server just checked its own key is the config's active attester.
      attester: deps.attest.signer.publicKey,
    });

    const { blockhash, lastValidBlockHeight } = await deps.rpc.getLatestBlockhash();
    const tx = new Transaction({ feePayer: new PublicKey(account), blockhash, lastValidBlockHeight });
    tx.add(...plan.instructions.map(toWeb3));
    const transaction = Buffer.from(tx.serialize({ requireAllSignatures: false, verifySignatures: false })).toString("base64");

    const expires = new Date(Number(plan.expiresAt) * 1000).toISOString().slice(11, 19);
    const body: ActionPostResponse = {
      type: "transaction",
      transaction,
      message: `You pay ${formatUnits(plan.payment, 6)} USDC for ${formatUnits(deal.tokenAmount, deal.tokenDecimals)} tokens. The signed price expires at ${expires} UTC; sign before then.`,
    };
    return { status: 200, body, headers };
  } catch (e) {
    if (e instanceof TakeCheckError) return actionError(422, e.message, headers);
    return asActionError(errorResult(e, deps.logError), headers);
  }
}

export function actionOptions(headers: Record<string, string>): ServiceResult {
  return { status: 204, body: null, headers };
}
