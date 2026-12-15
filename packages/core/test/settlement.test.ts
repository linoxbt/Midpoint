/**
 * The verification page's checks, on settlement transactions built from the
 * real pipeline: the recorded BONK market (fixture mode) evaluated, signed by
 * a test attester, logged with its raw responses, and wrapped in a
 * getTransaction-shaped response exactly as take (deals) and fill_bid (buy
 * requests) would send it, with the token balance changes the program makes.
 * Each tamper case must fail at its own step.
 */
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { keypairSigner, signAttestation } from "../src/attest";
import { base58Encode } from "../src/base58";
import { CLUSTER_INFO } from "../src/clusters";
import { parseCandles, parseTokenSnapshot } from "../src/coingecko";
import { evaluateLive } from "../src/evaluate";
import { FIXTURE_MARKET, fixtureCoinGecko } from "../src/fixture-market";
import { type Evaluation, type GuardReport, poolEntriesFromReport, runGuards } from "../src/guards";
import { sha256Hex } from "../src/http";
import {
  ED25519_PROGRAM_ID,
  fillBidTransactionInstructions,
  type Instruction,
  takeTransactionInstructions,
} from "../src/instructions";
import { paymentUsdc } from "../src/math";
import { associatedTokenAddress, bidPda, bidVaultPda, dealPda, vaultPda } from "../src/pda";
import {
  ENGINE_2_SINCE,
  enginesForMessage,
  MAX_SIGNATURES_SCANNED,
  findSettlementTransaction,
  type LoggedEvidence,
  PROVENANCE_PARTIAL,
  type OrderKind,
  type ParsedTransaction,
  parseTransactionResponse,
  type RawSource,
  SETTLE_LAYOUT,
  type SettledOrder,
  verifySettlement,
  type VerifyInput,
} from "../src/settlement";
import { SPL_TOKEN_PROGRAM_ID } from "../src/solana";
import { addr, mintCheckFor } from "./builders";
import idl from "../idl/midpoint.json" with { type: "json" };

const PROGRAM_ID = "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC";
const CLUSTER = CLUSTER_INFO.devnet;
const USDC = CLUSTER.usdcMint;
const MINT = addr(41);
const SELLER = addr(42);
const BUYER = addr(43);
const SEED = new Uint8Array(32).map((_, i) => i + 1);

interface Balance {
  owner: string;
  mint: string;
  /** Token account address; the owner's associated account when absent. */
  account?: string;
  /** null: the account did not exist before (pre) or was closed (post). */
  pre: bigint | null;
  post: bigint | null;
}

/** An evaluation of the recorded market: 2 = today's signer (engine 3, method 2), 1 = engine 1, method 1. */
async function evaluate(engine: 1 | 2) {
  const now = FIXTURE_MARKET.now;
  const live = await evaluateLive(
    { coingecko: fixtureCoinGecko(), checkMint: async (m) => mintCheckFor("classic-revoked", m) },
    MINT,
    now,
  );
  const sources: RawSource[] = live.sources.map((s) => ({
    kind: s.kind,
    pool: s.pool,
    url: s.url,
    sha256: s.sha256,
    fetchedAtMs: s.fetchedAtMs,
    body: s.text,
  }));
  if (engine === 2) return { evaluation: live as Evaluation, sources };
  const token = parseTokenSnapshot(sources.find((s) => s.kind === "token")!.body);
  const candles = new Map(sources.filter((s) => s.kind === "candles").map((s) => [s.pool!, parseCandles(s.body)]));
  const evaluation = runGuards({ mint: MINT, mode: "fixture", now, mintCheck: live.mintCheck, token, candles, engine: 1 });
  return { evaluation, sources };
}

async function fixture(kind: OrderKind = "deal", engine: 1 | 2 = 2) {
  const { ed25519 } = await import("@noble/curves/ed25519.js");
  const pub = ed25519.getPublicKey(SEED);
  const signer = keypairSigner(Uint8Array.from([...SEED, ...pub]));
  const now = FIXTURE_MARKET.now;
  const { evaluation, sources } = await evaluate(engine);
  expect(evaluation.report.decision).toBe("accepted");

  const createdAt = BigInt(now - 600);
  const [address] = kind === "deal" ? dealPda(PROGRAM_ID, SELLER, 7n) : bidPda(PROGRAM_ID, BUYER, 7n);
  const signed = await signAttestation(
    evaluation,
    { genesisHash: CLUSTER.genesisHash, programId: PROGRAM_ID, deal: address, tokenMint: MINT, createdAt },
    signer,
    now,
  );
  const tokenAmount = 250_000_000_000n;
  const tokenDecimals = 6;
  const discountBps = 300;
  const payment = paymentUsdc({ tokenAmount, tokenDecimals, priceUsdE18: signed.args.priceUsdE18, discountBps });
  const maxPayment = payment + payment / 100n;
  const minProceeds = payment - 1000n;
  const sig = { attesterPubkey: pub, signature: signed.signature, message: signed.message, args: signed.args };
  const common = { programId: PROGRAM_ID, seller: SELLER, buyer: BUYER, tokenMint: MINT, tokenProgram: SPL_TOKEN_PROGRAM_ID, usdcMint: USDC };

  const instructions =
    kind === "deal"
      ? takeTransactionInstructions({ ...common, ...sig, deal: address, maxPaymentUsdc: maxPayment })
      : fillBidTransactionInstructions({ ...common, ...sig, bid: address, minProceedsUsdc: minProceeds });

  const order: SettledOrder = {
    kind,
    address,
    status: "Settled",
    seller: SELLER,
    buyer: BUYER,
    tokenMint: MINT,
    tokenDecimals,
    tokenAmount,
    discountBps,
    createdAt,
    expiresAt: createdAt + 86_400n,
    paymentUsdc: payment,
    priceUsdE18: signed.args.priceUsdE18,
    attestationDigest: signed.digest,
    settledAt: BigInt(now + 20),
    minProceedsUsdc: kind === "deal" ? minProceeds : null,
    maxPaymentUsdc: kind === "bid" ? maxPayment : null,
  };
  // The program's transfers, as a node reports them: the vault (owned by the
  // order PDA) is emptied and closed, so it has no post balance.
  const balances: Balance[] =
    kind === "deal"
      ? [
          { owner: BUYER, mint: USDC, pre: 10_000_000n, post: 10_000_000n - payment },
          { owner: SELLER, mint: USDC, pre: null, post: payment },
          { owner: address, mint: MINT, account: vaultPda(PROGRAM_ID, address)[0], pre: tokenAmount, post: null },
          { owner: BUYER, mint: MINT, pre: null, post: tokenAmount },
        ]
      : [
          { owner: address, mint: USDC, account: bidVaultPda(PROGRAM_ID, address)[0], pre: maxPayment, post: null },
          { owner: SELLER, mint: USDC, pre: null, post: payment },
          { owner: BUYER, mint: USDC, pre: 0n, post: maxPayment - payment },
          { owner: SELLER, mint: MINT, pre: tokenAmount + 5n, post: 5n },
          { owner: BUYER, mint: MINT, pre: null, post: tokenAmount },
        ];
  const report = JSON.parse(JSON.stringify(evaluation.report)) as GuardReport;
  const logged: LoggedEvidence = {
    messageHex: bytesToHex(signed.message),
    attester: base58Encode(pub),
    mode: "fixture",
    report,
    sourceHashes: sources.map(({ kind: k, pool, url, sha256, fetchedAtMs }) => ({ kind: k, pool, url, sha256, fetchedAtMs })),
  };
  return { instructions, order, balances, logged, sources, payment, maxPayment, minProceeds, attester: base58Encode(pub), evaluation };
}

/** A getTransaction (encoding "json") result for these instructions. */
function txJson(instructions: Instruction[], balances: Balance[], opts: { err?: unknown; loadedSplit?: boolean } = {}) {
  const keys: string[] = [instructions.at(-1)?.keys[0]?.pubkey ?? BUYER];
  const index = (k: string) => {
    let i = keys.indexOf(k);
    if (i < 0) i = keys.push(k) - 1;
    return i;
  };
  const ixs = instructions.map((ix) => ({
    programIdIndex: index(ix.programId),
    accounts: ix.keys.map((k) => index(k.pubkey)),
    data: base58Encode(ix.data),
  }));
  const tokenAccounts = balances.map((b) => index(b.account ?? associatedTokenAddress(b.owner, b.mint, SPL_TOKEN_PROGRAM_ID)));
  const entry = (i: number, amount: bigint) => ({
    accountIndex: tokenAccounts[i]!,
    mint: balances[i]!.mint,
    owner: balances[i]!.owner,
    uiTokenAmount: { amount: amount.toString(), decimals: 6 },
  });
  let accountKeys = keys;
  let loadedAddresses = { writable: [] as string[], readonly: [] as string[] };
  if (opts.loadedSplit) {
    // Move the last three keys into a lookup table's readonly set; indices are unchanged.
    accountKeys = keys.slice(0, -3);
    loadedAddresses = { writable: [], readonly: keys.slice(-3) };
  }
  return {
    slot: 123,
    blockTime: FIXTURE_MARKET.now + 20,
    transaction: { message: { accountKeys, instructions: ixs }, signatures: ["sig"] },
    meta: {
      err: opts.err ?? null,
      loadedAddresses,
      preTokenBalances: balances.flatMap((b, i) => (b.pre === null ? [] : [entry(i, b.pre)])),
      postTokenBalances: balances.flatMap((b, i) => (b.post === null ? [] : [entry(i, b.post)])),
    },
  };
}

async function setup(kind: OrderKind = "deal", engine: 1 | 2 = 2) {
  const f = await fixture(kind, engine);
  const tx = parseTransactionResponse(txJson(f.instructions, f.balances), "sig");
  const input: VerifyInput = {
    tx,
    programId: PROGRAM_ID,
    order: f.order,
    usdcMint: USDC,
    currentAttester: f.attester,
    expectedGenesisHash: CLUSTER.genesisHash,
    chainGenesisHash: CLUSTER.genesisHash,
    logged: f.logged,
    sources: f.sources,
  };
  return { f, tx, input };
}

function statuses(input: VerifyInput) {
  return Object.fromEntries(verifySettlement(input).steps.map((s) => [s.id, s.status]));
}

function failedAt(input: VerifyInput): { id: string; detail: string } {
  const result = verifySettlement(input);
  expect(result.ok).toBe(false);
  expect(result.verdict).toBe("failed");
  const failed = result.steps.filter((s) => s.status === "fail");
  expect(failed).toHaveLength(1);
  return failed[0]!;
}

function withIx(tx: ParsedTransaction, index: number, change: (data: Uint8Array) => Uint8Array): ParsedTransaction {
  return {
    ...tx,
    instructions: tx.instructions.map((ix, i) => (i === index ? { ...ix, data: change(ix.data.slice()) } : ix)),
  };
}

function withBalances(f: Awaited<ReturnType<typeof fixture>>, change: (b: Balance) => Balance): ParsedTransaction {
  return parseTransactionResponse(txJson(f.instructions, f.balances.map(change)), "sig");
}

const ALL_PASS = [
  ["extract", "pass"],
  ["signature", "pass"],
  ["attester", "pass"],
  ["message", "pass"],
  ["payment", "pass"],
  ["pools", "pass"],
  ["sources", "pass"],
  ["provenance", "pass"],
];

describe("verifySettlement: deals (recorded market, SIMULATED TEST DATA settlement)", () => {
  it("passes all eight steps on an honest settlement", async () => {
    const { f, input } = await setup();
    const result = verifySettlement(input);
    expect(result.steps.map((s) => [s.id, s.status])).toEqual(ALL_PASS);
    expect(result.verdict).toBe("verified");
    expect(result.ok).toBe(true);
    expect(result.maxPaymentUsdc).toBe(f.maxPayment);
    expect(result.minProceedsUsdc).toBe(f.minProceeds);
    expect(result.usdcPaid).toBe(f.payment);
    expect(result.usdcReceived).toBe(f.payment);
    expect(result.tokensReceived).toBe(f.order.tokenAmount);
    expect(result.message?.deal).toBe(f.order.address);
    expect(result.attesterIsCurrent).toBe(true);
    expect(result.recomputed?.priceUsdE18).toBe(f.evaluation.report.priceUsdE18);
  });

  it("rebuilds the signed pools_hash from the report's JSON and the logged evidence (method 2)", async () => {
    const { f } = await setup();
    const { poolsHash, poolsHashV2 } = await import("../src/pools");
    const list = poolsHash(poolEntriesFromReport(f.logged.report.pools));
    expect(bytesToHex(list)).toBe(f.evaluation.report.poolListHashHex);
    const sources = f.logged.sourceHashes.map((h) => ({ kind: h.kind, pool: h.pool, sha256: h.sha256, fetchedAtMs: h.fetchedAtMs! }));
    const bound = poolsHashV2({ poolListHash: list, sources, evaluatedAt: f.logged.report.evaluatedAt, engine: 3 });
    expect(bytesToHex(bound)).toBe(f.evaluation.report.poolsHashHex);
    expect(f.evaluation.args!.method).toBe(2);
    expect(f.evaluation.report.method).toBe(2);
  });

  it("reads keys loaded from an address lookup table", async () => {
    const { f, input } = await setup();
    const tx = parseTransactionResponse(txJson(f.instructions, f.balances, { loadedSplit: true }), "sig");
    expect(verifySettlement({ ...input, tx }).verdict).toBe("verified");
  });

  it("notes a local validator instead of comparing the node's genesis hash", async () => {
    const { input } = await setup();
    const result = verifySettlement({ ...input, chainGenesisHash: null });
    expect(result.ok).toBe(true);
    expect(result.steps.find((s) => s.id === "message")?.detail).toMatch(/local validator/);
  });

  describe("an unchecked step is never reported as verified", () => {
    it("no log record: steps 6 to 8 skipped, verdict partial", async () => {
      const { input } = await setup();
      const result = verifySettlement({ ...input, logged: null });
      expect(result.verdict).toBe("partial");
      expect(result.ok).toBe(false);
      expect(result.steps.slice(-3).map((s) => [s.id, s.status])).toEqual([
        ["pools", "skipped"],
        ["sources", "skipped"],
        ["provenance", "skipped"],
      ]);
      expect(result.steps.slice(0, 5).every((s) => s.status === "pass")).toBe(true);
    });

    it("raw responses unavailable: step 7 skipped, verdict partial", async () => {
      const { input } = await setup();
      const result = verifySettlement({ ...input, sources: null });
      expect(result.verdict).toBe("partial");
      expect(result.ok).toBe(false);
      expect(result.steps.at(-2)).toMatchObject({ id: "sources", status: "skipped" });
      expect(result.steps.at(-1)).toMatchObject({ id: "provenance", status: "skipped" });
    });

    it("F12: a browser without exact JSON numbers: recomputation partial, not failed", async () => {
      const { input } = await setup();
      const result = verifySettlement({ ...input, exactJson: false });
      expect(result.verdict).toBe("partial");
      expect(result.ok).toBe(false);
      expect(result.steps.filter((s) => s.status === "fail")).toEqual([]);
      expect(result.steps.at(-2)).toMatchObject({ id: "sources", status: "skipped" });
      expect(result.steps.at(-2)?.detail).toMatch(/^Partial: this browser cannot parse exact numbers/);
      // Tampered bodies still fail: the hashes are checked first.
      const sources = input.sources!.map((s, i) => (i === 1 ? { ...s, body: `${s.body} ` } : s));
      expect(failedAt({ ...input, exactJson: false, sources }).id).toBe("sources");
      // Default: this runtime has source text access.
      expect(verifySettlement(input).verdict).toBe("verified");
    });

    it("a record whose bodies are not stored: step 7 skipped, verdict partial", async () => {
      const { input } = await setup();
      const result = verifySettlement({ ...input, sources: [] });
      expect(result.verdict).toBe("partial");
      expect(result.steps.at(-2)?.detail).toMatch(/not stored/);
    });
  });

  describe("attester rotation (the key comes from the transaction, not today's config)", () => {
    it("a settlement signed by a key that has since been rotated out still verifies", async () => {
      const { input } = await setup();
      const result = verifySettlement({ ...input, currentAttester: addr(45) });
      expect(result.verdict).toBe("verified");
      expect(result.attesterIsCurrent).toBe(false);
      expect(result.steps.find((s) => s.id === "attester")?.detail).toMatch(/rotated since/);
    });

    it("today's attester unknown changes nothing", async () => {
      const { input } = await setup();
      const result = verifySettlement({ ...input, currentAttester: null });
      expect(result.verdict).toBe("verified");
      expect(result.attesterIsCurrent).toBeNull();
    });
  });

  describe("tampering fails at the right step", () => {
    it("a failed transaction", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, tx: { ...input.tx, failed: true } }).id).toBe("extract");
    });

    it("an order that is not settled", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, order: { ...input.order, status: "Cancelled" } }).id).toBe("extract");
    });

    it("no instruction for this deal", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, order: { ...input.order, address: addr(99) } }).detail).toMatch(/no top-level take/);
    });

    it("a fill_bid transaction offered for a deal", async () => {
      const { input } = await setup();
      const bid = await setup("bid");
      expect(failedAt({ ...input, tx: bid.tx }).detail).toMatch(/no top-level take/);
    });

    it("a verify instruction whose offsets point at another instruction", async () => {
      const { input } = await setup();
      const take = input.tx.instructions.findIndex((ix) => ix.programId === PROGRAM_ID);
      const tx = withIx(input.tx, take - 1, (d) => {
        d[14] = 4; // message_instruction_index = take
        d[15] = 0;
        return d;
      });
      expect(failedAt({ ...input, tx }).detail).toMatch(/offset points outside/);
    });

    it("a verify instruction that is not immediately before take", async () => {
      const { input } = await setup();
      const take = input.tx.instructions.findIndex((ix) => ix.programId === PROGRAM_ID);
      const instructions = [...input.tx.instructions];
      [instructions[take - 1], instructions[take - 2]] = [instructions[take - 2]!, instructions[take - 1]!];
      expect(instructions[take - 2]?.programId).toBe(ED25519_PROGRAM_ID);
      expect(failedAt({ ...input, tx: { ...input.tx, instructions } }).detail).toMatch(/not an Ed25519/);
    });

    it("a signature with one byte changed", async () => {
      const { input } = await setup();
      const take = input.tx.instructions.findIndex((ix) => ix.programId === PROGRAM_ID);
      const tx = withIx(input.tx, take - 1, (d) => {
        d[48] = d[48]! ^ 1; // first signature byte (web3.js layout: header, key, signature, message)
        return d;
      });
      expect(failedAt({ ...input, tx }).id).toBe("signature");
    });

    it("a take that names an account other than the program's config", async () => {
      const { input } = await setup();
      const take = input.tx.instructions.findIndex((ix) => ix.programId === PROGRAM_ID);
      const instructions = input.tx.instructions.map((ix, i) =>
        i === take ? { ...ix, accounts: ix.accounts.map((a, j) => (j === SETTLE_LAYOUT.deal.config ? addr(46) : a)) } : ix,
      );
      expect(failedAt({ ...input, tx: { ...input.tx, instructions } }).id).toBe("attester");
    });

    it("a different genesis hash on the node", async () => {
      const { input } = await setup();
      const failed = failedAt({ ...input, chainGenesisHash: CLUSTER_INFO["mainnet-beta"].genesisHash });
      expect(failed).toMatchObject({ id: "message" });
      expect(failed.detail).toMatch(/RPC node reports/);
    });

    it("a deal whose created_at differs from the message", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, order: { ...input.order, createdAt: input.order.createdAt + 1n } }).detail).toMatch(/created_at/);
    });

    it("a digest on the deal that is not the message's", async () => {
      const { input } = await setup();
      const digest = input.order.attestationDigest.slice();
      digest[0] = digest[0]! ^ 1;
      expect(failedAt({ ...input, order: { ...input.order, attestationDigest: digest } }).detail).toMatch(/digest/);
    });

    it("take arguments that differ from the signed message", async () => {
      const { input } = await setup();
      const take = input.tx.instructions.findIndex((ix) => ix.programId === PROGRAM_ID);
      const tx = withIx(input.tx, take, (d) => {
        d[d.length - 1] = d[d.length - 1]! ^ 1; // expires_at's top byte
        return d;
      });
      expect(failedAt({ ...input, tx }).detail).toMatch(/arguments passed to take/);
    });

    it("a settlement after the attestation expired", async () => {
      const { input } = await setup();
      const settledAt = input.order.settledAt + 10_000n;
      expect(failedAt({ ...input, order: { ...input.order, settledAt } }).detail).toMatch(/attestation expired/);
    });

    it("a recorded payment that disagrees with the formula", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, order: { ...input.order, paymentUsdc: input.order.paymentUsdc + 1n } }).id).toBe("payment");
    });

    it("USDC that did not reach the seller in full", async () => {
      const { f, input } = await setup();
      const tx = withBalances(f, (b) => (b.owner === SELLER && b.mint === USDC ? { ...b, post: b.post! - 1n } : b));
      expect(failedAt({ ...input, tx }).detail).toMatch(/seller's USDC changed/);
    });

    it("a payment below the seller's minimum", async () => {
      const { input } = await setup();
      const minProceedsUsdc = input.order.paymentUsdc + 1n;
      expect(failedAt({ ...input, order: { ...input.order, minProceedsUsdc } }).detail).toMatch(/below the seller's minimum/);
    });

    it("tokens that did not reach the buyer", async () => {
      const { f, input } = await setup();
      const tx = withBalances(f, (b) => (b.owner === BUYER && b.mint === MINT ? { ...b, post: b.post! - 1n } : b));
      expect(failedAt({ ...input, tx }).detail).toMatch(/buyer received 249999999999 token base units/);
    });

    it("a vault that released less than the deal's amount", async () => {
      const { f, input } = await setup();
      const tx = withBalances(f, (b) => (b.owner === f.order.address ? { ...b, post: 1n } : b));
      expect(failedAt({ ...input, tx }).detail).toMatch(/vault released/);
    });

    it("a logged record with another message", async () => {
      const { input } = await setup();
      const messageHex = `00${input.logged!.messageHex.slice(2)}`;
      expect(failedAt({ ...input, logged: { ...input.logged!, messageHex } }).detail).toMatch(/logged message differs/);
    });

    it("a logged record naming another signer", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, logged: { ...input.logged!, attester: addr(45) } }).detail).toMatch(/log names signer/);
    });

    it("a logged pool list with one reserve off by a cent", async () => {
      const { input } = await setup();
      const report = structuredClone(input.logged!.report);
      const p = report.pools.find((x) => x.status === "used")!;
      p.reserveUsd = String(Number(p.reserveUsd) + 0.01);
      expect(failedAt({ ...input, logged: { ...input.logged!, report } }).id).toBe("pools");
    });

    it("a logged pool list missing a pool", async () => {
      const { input } = await setup();
      const report = { ...input.logged!.report, pools: input.logged!.report.pools.slice(1) };
      expect(failedAt({ ...input, logged: { ...input.logged!, report } }).id).toBe("pools");
    });

    it("a raw response that does not hash to its logged value", async () => {
      const { input } = await setup();
      const sources = input.sources!.map((s, i) => (i === 1 ? { ...s, body: `${s.body} ` } : s));
      const failed = failedAt({ ...input, sources });
      expect(failed.id).toBe("sources");
      expect(failed.detail).toMatch(/3 of 4 responses match/);
    });

    it("a raw response that was swapped for another with a matching logged hash (method 2: the signed hash binds the digest)", async () => {
      const { input } = await setup();
      const i = input.sources!.findIndex((s) => s.kind === "candles");
      const forged = `${input.sources![i]!.body} `;
      const sources = input.sources!.map((s, j) => (j === i ? { ...s, body: forged, sha256: sha256Hex(forged) } : s));
      const sourceHashes = input.logged!.sourceHashes.map((h, j) => (j === i ? { ...h, sha256: sha256Hex(forged) } : h));
      const failed = failedAt({ ...input, sources, logged: { ...input.logged!, sourceHashes } });
      expect(failed.id).toBe("pools");
      expect(failed.detail).toMatch(/response digests, fetch times and evaluation time hash to/);
    });

    it("a logged fetch time other than the one signed (method 2)", async () => {
      const { input } = await setup();
      const sourceHashes = input.logged!.sourceHashes.map((h, j) => (j === 0 ? { ...h, fetchedAtMs: h.fetchedAtMs! - 1 } : h));
      expect(failedAt({ ...input, logged: { ...input.logged!, sourceHashes } }).id).toBe("pools");
      // A downloaded body whose fetch time differs from the log's fails the hash check.
      const sources = input.sources!.map((s, j) => (j === 0 ? { ...s, fetchedAtMs: s.fetchedAtMs - 1 } : s));
      expect(failedAt({ ...input, sources }).id).toBe("sources");
    });

    it("a method-1 raw response swapped for another with a matching logged hash", async () => {
      // A log that rewrites a body and its hash together passes the hash check;
      // re-running the guards on it no longer gives the signed price.
      const { input } = await setup("deal", 1);
      const i = input.sources!.findIndex((s) => s.kind === "candles");
      const body = input.sources![i]!.body;
      const parsed = JSON.parse(body) as { data: { attributes: { ohlcv_list: number[][] } } };
      const list = parsed.data.attributes.ohlcv_list;
      const last = list.find((c) => c[0]! + 60 <= FIXTURE_MARKET.now)!;
      last[4] = last[4]! * 1.01; // close up 1%
      const forged = JSON.stringify(parsed);
      const sources = input.sources!.map((s, j) => (j === i ? { ...s, body: forged, sha256: sha256Hex(forged) } : s));
      const sourceHashes = input.logged!.sourceHashes.map((h, j) => (j === i ? { ...h, sha256: sha256Hex(forged) } : h));
      const failed = failedAt({ ...input, sources, logged: { ...input.logged!, sourceHashes } });
      expect(failed.id).toBe("sources");
      expect(failed.detail).toMatch(/Recomputed from the logged responses \(engine 1\): price/);
    });

    it("a logged evaluation time other than the one the signed price came from", async () => {
      const { input } = await setup();
      const report = { ...input.logged!.report, evaluatedAt: input.logged!.report.evaluatedAt - 600 };
      // Method 2 signs the evaluation time: caught at the pools hash.
      expect(failedAt({ ...input, logged: { ...input.logged!, report } }).id).toBe("pools");
      // Method 1 did not: caught by recomputing.
      const old = await setup("deal", 1);
      const oldReport = { ...old.input.logged!.report, evaluatedAt: old.input.logged!.report.evaluatedAt - 600 };
      expect(failedAt({ ...old.input, logged: { ...old.input.logged!, report: oldReport } }).id).toBe("sources");
    });

    it("logged fixture data for a mainnet message, or a logged replay (S3)", async () => {
      const { input } = await setup();
      const replay = failedAt({ ...input, logged: { ...input.logged!, mode: "replay" } });
      expect(replay).toMatchObject({ id: "sources" });
      expect(replay.detail).toMatch(/mode "replay", which is never signed/);
      // The audit's reproduction: logged mode "fixture" skipped the issued_at check, on any cluster.
      const { recomputeFromSources } = await import("../src/settlement");
      const { decodeMessage } = await import("../src/message");
      const m = decodeMessage(Uint8Array.from(Buffer.from(input.logged!.messageHex, "hex")));
      const mainnet = { ...m, genesisHash: CLUSTER_INFO["mainnet-beta"].genesisHash, issuedAt: m.issuedAt + 30n * 86_400n };
      const res = recomputeFromSources({ sources: input.sources!, logged: input.logged!, message: mainnet, tokenDecimals: 6 });
      expect(res.status).toBe("fail");
      expect(res.detail).toMatch(/refused outside devnet and localnet/);
      const local = { ...m, genesisHash: CLUSTER_INFO.localnet.genesisHash };
      expect(recomputeFromSources({ sources: input.sources!, logged: input.logged!, message: local, tokenDecimals: 6 }).status).toBe("pass");
    });

    it("a live record whose evaluation time is far from issued_at", async () => {
      // Method 1 (method 2 signs the evaluation time, so step 6 would catch it first).
      const { input } = await setup("deal", 1);
      const report = { ...input.logged!.report, evaluatedAt: input.logged!.report.evaluatedAt - 3600 };
      const failed = failedAt({ ...input, logged: { ...input.logged!, mode: "live", report } });
      expect(failed.detail).toMatch(/more than 60 s from issued_at/);
    });
  });

  it("skips every step after the first failure", async () => {
    const { input } = await setup();
    const sig = input.tx.instructions.findIndex((ix) => ix.programId === ED25519_PROGRAM_ID);
    const tx = withIx(input.tx, sig, (d) => {
      d[48] = d[48]! ^ 1;
      return d;
    });
    expect(statuses({ ...input, tx })).toEqual({
      extract: "pass",
      signature: "fail",
      attester: "skipped",
      message: "skipped",
      payment: "skipped",
      pools: "skipped",
      sources: "skipped",
      provenance: "skipped",
    });
  });
});

describe("verifySettlement: logged under the previous guard rules", () => {
  it("recomputes a method-1 record under the engine its issued_at implies; provenance is partial", async () => {
    const { f, input } = await setup("deal", 1);
    expect(f.logged.report.engine).toBeUndefined();
    expect(f.evaluation.args!.method).toBe(1);
    // The price the recorded market gave before completed-candle windows and capped weights.
    expect(f.evaluation.report.priceUsdE18).toBe("1897047900778");
    const result = verifySettlement(input);
    expect(result.steps.map((s) => [s.id, s.status])).toEqual([...ALL_PASS.slice(0, -1), ["provenance", "skipped"]]);
    expect(result.verdict).toBe("partial");
    expect(result.ok).toBe(false);
    expect(result.steps.find((s) => s.id === "sources")?.detail).toMatch(/engine 1, from the signed method 1/);
    expect(result.steps.at(-1)?.detail).toBe(PROVENANCE_PARTIAL);
    expect(PROVENANCE_PARTIAL).toMatch(/^Partial: signed before provenance binding/);
  });

  it("derives the engine from the signed message, never from the log's report.engine", async () => {
    // Method 2: engine 3 whatever the log claims.
    const { input } = await setup("deal", 2);
    const report = { ...input.logged!.report };
    delete report.engine;
    expect(verifySettlement({ ...input, logged: { ...input.logged!, report } }).verdict).toBe("verified");
    // Method 1 issued before engine 2 existed: engine 1, even when the log claims engine 2.
    const old = await setup("deal", 1);
    const claims2 = { ...old.input.logged!.report, engine: 2 };
    const r = verifySettlement({ ...old.input, logged: { ...old.input.logged!, report: claims2 } });
    expect(r.steps.find((s) => s.id === "sources")).toMatchObject({ status: "pass" });
    expect(r.steps.find((s) => s.id === "sources")?.detail).toMatch(/engine 1/);
  });

  it("maps method and issued_at to engines", () => {
    expect(enginesForMessage({ method: 2, issuedAt: 1n })).toEqual([3]);
    expect(enginesForMessage({ method: 1, issuedAt: BigInt(ENGINE_2_SINCE - 1) })).toEqual([1]);
    expect(enginesForMessage({ method: 1, issuedAt: BigInt(ENGINE_2_SINCE) })).toEqual([2, 1]);
    expect(enginesForMessage({ method: 1, issuedAt: BigInt(ENGINE_2_SINCE + 86_400) })).toEqual([2]);
    expect(enginesForMessage({ method: 3, issuedAt: 1n })).toEqual([]);
  });
});

describe("verifySettlement: filled buy requests (fill_bid)", () => {
  it("passes all eight steps, with the escrow split between seller and refund", async () => {
    const { f, input } = await setup("bid");
    const result = verifySettlement(input);
    expect(result.steps.map((s) => [s.id, s.status])).toEqual(ALL_PASS);
    expect(result.verdict).toBe("verified");
    expect(result.message?.deal).toBe(f.order.address);
    expect(result.maxPaymentUsdc).toBe(f.maxPayment);
    expect(result.minProceedsUsdc).toBe(f.minProceeds);
    expect(result.usdcPaid).toBe(f.payment);
    expect(result.usdcReceived).toBe(f.payment);
    expect(result.tokensReceived).toBe(f.order.tokenAmount);
  });

  it("does not accept a take transaction for a bid", async () => {
    const { input } = await setup("bid");
    const deal = await setup("deal");
    expect(failedAt({ ...input, tx: deal.tx }).detail).toMatch(/no top-level fill_bid/);
  });

  it("a refund short of the escrow remainder", async () => {
    const { f, input } = await setup("bid");
    const tx = withBalances(f, (b) => (b.owner === BUYER && b.mint === USDC ? { ...b, post: b.post! - 1n } : b));
    expect(failedAt({ ...input, tx }).detail).toMatch(/buyer's refund/);
  });

  it("an escrow that did not release everything", async () => {
    const { f, input } = await setup("bid");
    const tx = withBalances(f, (b) => (b.owner === f.order.address ? { ...b, post: 1n } : b));
    expect(failedAt({ ...input, tx }).detail).toMatch(/escrow released/);
  });

  it("tokens that the seller did not deliver to the buyer", async () => {
    const { f, input } = await setup("bid");
    const tx = withBalances(f, (b) => (b.owner === BUYER && b.mint === MINT ? { ...b, post: 0n } : b));
    expect(failedAt({ ...input, tx }).detail).toMatch(/buyer received 0 token base units/);
  });

  it("a payment below the minimum the seller passed to fill_bid", async () => {
    const { input } = await setup("bid");
    const fill = input.tx.instructions.findIndex((ix) => ix.programId === PROGRAM_ID);
    const tx = withIx(input.tx, fill, (d) => {
      new DataView(d.buffer, d.byteOffset).setBigUint64(8, input.order.paymentUsdc + 1n, true);
      return d;
    });
    expect(failedAt({ ...input, tx }).detail).toMatch(/below the seller's minimum/);
  });
});

describe("settling instruction layout", () => {
  it("matches the IDL's account order for take and fill_bid", () => {
    const accounts = (name: string) =>
      (idl as { instructions: { name: string; accounts: { name: string }[] }[] }).instructions
        .find((i) => i.name === name)!
        .accounts.map((a) => a.name);
    const take = accounts("take");
    expect(take.length).toBe(SETTLE_LAYOUT.deal.minAccounts);
    expect(take[SETTLE_LAYOUT.deal.signer]).toBe("buyer");
    expect(take[SETTLE_LAYOUT.deal.config]).toBe("config");
    expect(take[SETTLE_LAYOUT.deal.order]).toBe("deal");
    expect(take[SETTLE_LAYOUT.deal.seller]).toBe("seller");
    expect(take[SETTLE_LAYOUT.deal.tokenMint]).toBe("token_mint");
    expect(take[SETTLE_LAYOUT.deal.usdcMint]).toBe("usdc_mint");
    const fill = accounts("fill_bid");
    expect(fill.length).toBe(SETTLE_LAYOUT.bid.minAccounts);
    expect(fill[SETTLE_LAYOUT.bid.signer]).toBe("seller");
    expect(fill[SETTLE_LAYOUT.bid.config]).toBe("config");
    expect(fill[SETTLE_LAYOUT.bid.order]).toBe("bid");
    expect(fill[SETTLE_LAYOUT.bid.buyer]).toBe("buyer");
    expect(fill[SETTLE_LAYOUT.bid.tokenMint]).toBe("token_mint");
    expect(fill[SETTLE_LAYOUT.bid.usdcMint]).toBe("usdc_mint");
  });
});

describe("findSettlementTransaction", () => {
  interface Row {
    signature: string;
    err: unknown;
    blockTime?: number | null;
  }

  /** A node holding `rows` (newest first) and their transactions; records every call. */
  function node(rows: Row[], store: Record<string, unknown>) {
    const calls: { limit: number; before: string | null }[] = [];
    const fetched: string[] = [];
    const rpc = {
      async call<T>(method: string, params: unknown[]): Promise<T> {
        expect(method).toBe("getSignaturesForAddress");
        const { limit, before } = params[1] as { limit: number; before?: string };
        calls.push({ limit, before: before ?? null });
        const start = before === undefined ? 0 : rows.findIndex((r) => r.signature === before) + 1;
        return rows.slice(start, start + limit) as T;
      },
      async getTransactionJson(s: string) {
        fetched.push(s);
        return store[s] ?? null;
      },
    };
    return { rpc, calls, fetched };
  }

  it("skips failed and unrelated transactions and returns the take", async () => {
    const f = await fixture();
    const store: Record<string, unknown> = {
      a: txJson(f.instructions.slice(0, 2), []),
      b: txJson(f.instructions, f.balances, { err: { InstructionError: [4, { Custom: 6028 }] } }),
      c: txJson(f.instructions, f.balances),
      d: null,
    };
    const rows = ["d", "a", "x", "b", "c"].map((s) => ({ signature: s, err: s === "x" ? { e: 1 } : null }));
    const { rpc, fetched } = node(rows, store);
    const tx = await findSettlementTransaction(rpc, PROGRAM_ID, "deal", f.order.address);
    expect(tx?.signature).toBe("c");
    expect(fetched).toEqual(["d", "a", "b", "c"]); // the known-failed signature is never fetched
  });

  it("pages back past a flood of unrelated transactions on the deal address", async () => {
    const f = await fixture();
    const spam = Array.from({ length: 250 }, (_, i) => ({ signature: `spam${i}`, err: null }));
    const store: Record<string, unknown> = { take: txJson(f.instructions, f.balances) };
    for (const s of spam) store[s.signature] = txJson(f.instructions.slice(0, 1), []);
    const { rpc, calls } = node([...spam, { signature: "take", err: null }], store);
    const tx = await findSettlementTransaction(rpc, PROGRAM_ID, "deal", f.order.address);
    expect(tx?.signature).toBe("take");
    expect(calls).toEqual([
      { limit: 100, before: null },
      { limit: 100, before: "spam99" },
      { limit: 100, before: "spam199" },
    ]);
  });

  it("stops after the scan bound", async () => {
    const spam = Array.from({ length: 300 }, (_, i) => ({ signature: `spam${i}`, err: null }));
    const { rpc, calls, fetched } = node(spam, {});
    expect(await findSettlementTransaction(rpc, PROGRAM_ID, "deal", addr(1), { maxSignatures: 150 })).toBeNull();
    expect(calls).toEqual([
      { limit: 100, before: null },
      { limit: 50, before: "spam99" },
    ]);
    expect(fetched).toHaveLength(150);
  });

  it("S15: pages past a flood of 5,000 newer transactions without reading them, using settled_at", async () => {
    const f = await fixture();
    const settledAt = Number(f.order.settledAt);
    const spam = Array.from({ length: 5_000 }, (_, i) => ({ signature: `spam${i}`, err: null, blockTime: settledAt + 3_600 - i / 10 }));
    const older = Array.from({ length: 50 }, (_, i) => ({ signature: `old${i}`, err: null, blockTime: settledAt - 600 - i }));
    const store: Record<string, unknown> = { take: txJson(f.instructions, f.balances) };
    const rows = [...spam, { signature: "take", err: null, blockTime: settledAt }, ...older];
    const { rpc, calls, fetched } = node(rows, store);
    // Without settled_at, the old 1,000-signature bound would have given up.
    expect(await findSettlementTransaction(rpc, PROGRAM_ID, "deal", f.order.address, { maxSignatures: 1_000 })).toBeNull();
    fetched.length = 0;
    calls.length = 0;
    const tx = await findSettlementTransaction(rpc, PROGRAM_ID, "deal", f.order.address, { settledAt: f.order.settledAt });
    expect(tx?.signature).toBe("take");
    // Only the settlement window is read: the 5,000 newer rows are skipped unread.
    expect(fetched).toEqual(["take"]);
    expect(calls).toHaveLength(51);
    expect(calls[50]).toEqual({ limit: 100, before: "spam4999" });
  });

  it("S15: stops once the pages are older than the settlement window", async () => {
    const settledAt = 1_800_000_000;
    const rows = Array.from({ length: 500 }, (_, i) => ({ signature: `s${i}`, err: null, blockTime: settledAt + 60 - i * 10 }));
    const { rpc, calls, fetched } = node(rows, {});
    expect(await findSettlementTransaction(rpc, PROGRAM_ID, "deal", addr(1), { settledAt })).toBeNull();
    // Rows from settledAt + 60 down to settledAt - 120 are read (19), then the scan stops inside the first page.
    expect(fetched).toHaveLength(19);
    expect(calls).toHaveLength(1);
  });

  it("scans up to 10,000 signatures by default", () => {
    expect(MAX_SIGNATURES_SCANNED).toBe(10_000);
  });

  it("finds a fill_bid for a buy request", async () => {
    const f = await fixture("bid");
    const { rpc } = node([{ signature: "fill", err: null }], { fill: txJson(f.instructions, f.balances) });
    expect((await findSettlementTransaction(rpc, PROGRAM_ID, "bid", f.order.address))?.signature).toBe("fill");
    expect(await findSettlementTransaction(rpc, PROGRAM_ID, "deal", f.order.address)).toBeNull();
  });

  it("checks a known signature first, before listing the address", async () => {
    const f = await fixture();
    const { rpc, calls } = node([], { mine: txJson(f.instructions, f.balances) });
    const tx = await findSettlementTransaction(rpc, PROGRAM_ID, "deal", f.order.address, { knownSignature: "mine" });
    expect(tx?.signature).toBe("mine");
    expect(calls).toEqual([]);
  });

  it("retries with backoff while a just-sent transaction is not yet indexed", async () => {
    const f = await fixture();
    const store: Record<string, unknown> = {};
    const { rpc, fetched } = node([], store);
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
      if (waits.length === 2) store.mine = txJson(f.instructions, f.balances); // indexed during the second wait
    };
    const tx = await findSettlementTransaction(rpc, PROGRAM_ID, "deal", f.order.address, {
      knownSignature: "mine",
      retryDelaysMs: [100, 200, 400],
      sleep,
    });
    expect(tx?.signature).toBe("mine");
    expect(waits).toEqual([100, 200]);
    expect(fetched).toEqual(["mine", "mine", "mine"]);
  });

  it("returns null when the order was never settled, after the retries", async () => {
    const { rpc } = node([], {});
    const waits: number[] = [];
    const found = await findSettlementTransaction(rpc, PROGRAM_ID, "deal", addr(1), {
      retryDelaysMs: [1, 2],
      sleep: async (ms) => void waits.push(ms),
    });
    expect(found).toBeNull();
    expect(waits).toEqual([1, 2]);
  });
});

describe("parseTransactionResponse", () => {
  it("rejects malformed responses with a clear error", () => {
    expect(() => parseTransactionResponse({}, "s")).toThrow(/transaction is not an object/);
    expect(() =>
      parseTransactionResponse(
        {
          slot: 1,
          meta: { err: null },
          transaction: { message: { accountKeys: ["a"], instructions: [{ programIdIndex: 3, accounts: [], data: "" }] } },
        },
        "s",
      ),
    ).toThrow(/out of range/);
  });
});
