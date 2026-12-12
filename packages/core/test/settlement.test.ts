/**
 * The verification page's checks, on a settlement transaction built from the
 * real pipeline: the recorded BONK market (fixture mode) evaluated, signed by
 * a test attester, and wrapped in a getTransaction-shaped response exactly as
 * the take flow would send it. Each tamper case must fail at its own step.
 */
import { describe, expect, it } from "vitest";

import { keypairSigner, signAttestation } from "../src/attest";
import { base58Encode } from "../src/base58";
import { CLUSTER_INFO } from "../src/clusters";
import { evaluateLive } from "../src/evaluate";
import { FIXTURE_MARKET, fixtureCoinGecko } from "../src/fixture-market";
import { poolEntriesFromReport } from "../src/guards";
import { ED25519_PROGRAM_ID, type Instruction, takeTransactionInstructions } from "../src/instructions";
import { paymentUsdc } from "../src/math";
import { associatedTokenAddress, dealPda } from "../src/pda";
import {
  type ParsedTransaction,
  findSettlementTransaction,
  parseTransactionResponse,
  verifySettlement,
  type VerifyInput,
} from "../src/settlement";
import { type ConfigAccount, type DealAccount, SPL_TOKEN_PROGRAM_ID } from "../src/solana";
import { addr, mintCheckFor } from "./builders";

const PROGRAM_ID = "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC";
const CLUSTER = CLUSTER_INFO.devnet;
const MINT = addr(41);
const SELLER = addr(42);
const BUYER = addr(43);
const SEED = new Uint8Array(32).map((_, i) => i + 1);

async function fixture() {
  const { ed25519 } = await import("@noble/curves/ed25519.js");
  const pub = ed25519.getPublicKey(SEED);
  const signer = keypairSigner(Uint8Array.from([...SEED, ...pub]));
  const now = FIXTURE_MARKET.now;
  const evaluation = await evaluateLive(
    { coingecko: fixtureCoinGecko(), checkMint: async (m) => mintCheckFor("classic-revoked", m) },
    MINT,
    now,
  );
  expect(evaluation.report.decision).toBe("accepted");

  const createdAt = BigInt(now - 600);
  const [dealAddress] = dealPda(PROGRAM_ID, SELLER, 7n);
  const signed = await signAttestation(
    evaluation,
    { genesisHash: CLUSTER.genesisHash, programId: PROGRAM_ID, deal: dealAddress, tokenMint: MINT, createdAt },
    signer,
    now,
  );
  const tokenAmount = 250_000_000_000n;
  const tokenDecimals = 6;
  const discountBps = 300;
  const payment = paymentUsdc({ tokenAmount, tokenDecimals, priceUsdE18: signed.args.priceUsdE18, discountBps });
  const maxPayment = payment + payment / 100n;

  const instructions = takeTransactionInstructions({
    programId: PROGRAM_ID,
    buyer: BUYER,
    deal: dealAddress,
    seller: SELLER,
    tokenMint: MINT,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    usdcMint: CLUSTER.usdcMint,
    maxPaymentUsdc: maxPayment,
    args: signed.args,
    attesterPubkey: pub,
    signature: signed.signature,
    message: signed.message,
  });

  const deal: DealAccount = {
    version: 1,
    seller: SELLER,
    dealId: 7n,
    allowedBuyer: BUYER,
    tokenMint: MINT,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    tokenDecimals,
    tokenAmount,
    minProceedsUsdc: payment - 1000n,
    discountBps,
    createdAt,
    expiresAt: createdAt + 86_400n,
    status: "Settled",
    buyer: BUYER,
    paymentUsdc: payment,
    priceUsdE18: signed.args.priceUsdE18,
    attestationDigest: signed.digest,
    settledAt: BigInt(now + 20),
    bump: 255,
    vaultBump: 254,
  };
  const config: ConfigAccount = { admin: addr(44), attester: signer.publicKey, usdcMint: CLUSTER.usdcMint, paused: false, bump: 253 };
  const balances = [
    { owner: BUYER, mint: CLUSTER.usdcMint, pre: 10_000_000n, post: 10_000_000n - payment },
    { owner: SELLER, mint: CLUSTER.usdcMint, pre: null, post: payment },
  ];
  return { instructions, deal, dealAddress, config, balances, report: evaluation.report, payment, maxPayment };
}

/** A getTransaction (encoding "json") result for these instructions. */
function txJson(
  instructions: Instruction[],
  balances: { owner: string; mint: string; pre: bigint | null; post: bigint }[],
  opts: { err?: unknown; loadedSplit?: boolean } = {},
) {
  const keys: string[] = [BUYER];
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
  const tokenAccounts = balances.map((b) => index(associatedTokenAddress(b.owner, b.mint, SPL_TOKEN_PROGRAM_ID)));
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
      postTokenBalances: balances.map((b, i) => entry(i, b.post)),
    },
  };
}

async function setup() {
  const f = await fixture();
  const tx = parseTransactionResponse(txJson(f.instructions, f.balances), "sig");
  const input: VerifyInput = {
    tx,
    programId: PROGRAM_ID,
    dealAddress: f.dealAddress,
    deal: f.deal,
    config: f.config,
    expectedGenesisHash: CLUSTER.genesisHash,
    chainGenesisHash: CLUSTER.genesisHash,
    loggedPools: poolEntriesFromReport(f.report.pools),
  };
  return { f, tx, input };
}

function statuses(input: VerifyInput) {
  return Object.fromEntries(verifySettlement(input).steps.map((s) => [s.id, s.status]));
}

function failedAt(input: VerifyInput): { id: string; detail: string } {
  const result = verifySettlement(input);
  expect(result.ok).toBe(false);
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

describe("verifySettlement (recorded market, SIMULATED TEST DATA settlement)", () => {
  it("passes every step on an honest settlement", async () => {
    const { f, input } = await setup();
    const result = verifySettlement(input);
    expect(result.steps.map((s) => [s.id, s.status])).toEqual([
      ["extract", "pass"],
      ["signature", "pass"],
      ["attester", "pass"],
      ["message", "pass"],
      ["payment", "pass"],
      ["pools", "pass"],
    ]);
    expect(result.ok).toBe(true);
    expect(result.maxPaymentUsdc).toBe(f.maxPayment);
    expect(result.usdcPaid).toBe(f.payment);
    expect(result.usdcReceived).toBe(f.payment);
    expect(result.message?.deal).toBe(f.dealAddress);
  });

  it("rebuilds the signed pools_hash from the report's JSON", async () => {
    const { f } = await setup();
    const roundTripped = JSON.parse(JSON.stringify(f.report.pools));
    const { poolsHash } = await import("../src/pools");
    const { bytesToHex } = await import("@noble/hashes/utils.js");
    expect(bytesToHex(poolsHash(poolEntriesFromReport(roundTripped)))).toBe(f.report.poolsHashHex);
  });

  it("reads keys loaded from an address lookup table", async () => {
    const f = await fixture();
    const tx = parseTransactionResponse(txJson(f.instructions, f.balances, { loadedSplit: true }), "sig");
    const { input } = await setup();
    expect(verifySettlement({ ...input, tx }).ok).toBe(true);
  });

  it("skips step 6 when the log has no record, and still passes steps 1 to 5", async () => {
    const { input } = await setup();
    const result = verifySettlement({ ...input, loggedPools: null });
    expect(result.ok).toBe(true);
    expect(result.steps.at(-1)).toMatchObject({ id: "pools", status: "skipped" });
  });

  it("notes a local validator instead of comparing the node's genesis hash", async () => {
    const { input } = await setup();
    const result = verifySettlement({ ...input, chainGenesisHash: null });
    expect(result.ok).toBe(true);
    expect(result.steps.find((s) => s.id === "message")?.detail).toMatch(/local validator/);
  });

  describe("tampering fails at the right step", () => {
    it("a failed transaction", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, tx: { ...input.tx, failed: true } }).id).toBe("extract");
    });

    it("a deal that is not settled", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, deal: { ...input.deal, status: "Cancelled" } }).id).toBe("extract");
    });

    it("no instruction for this deal", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, dealAddress: addr(99) }).detail).toMatch(/no top-level take/);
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

    it("a signer other than config.attester", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, config: { ...input.config, attester: addr(45) } }).id).toBe("attester");
    });

    it("a different genesis hash on the node", async () => {
      const { input } = await setup();
      const failed = failedAt({ ...input, chainGenesisHash: CLUSTER_INFO["mainnet-beta"].genesisHash });
      expect(failed).toMatchObject({ id: "message" });
      expect(failed.detail).toMatch(/RPC node reports/);
    });

    it("a deal whose created_at differs from the message", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, deal: { ...input.deal, createdAt: input.deal.createdAt + 1n } }).detail).toMatch(/created_at/);
    });

    it("a digest on the deal that is not the message's", async () => {
      const { input } = await setup();
      const digest = input.deal.attestationDigest.slice();
      digest[0] = digest[0]! ^ 1;
      expect(failedAt({ ...input, deal: { ...input.deal, attestationDigest: digest } }).detail).toMatch(/digest/);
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
      const settledAt = input.deal.settledAt + 10_000n;
      expect(failedAt({ ...input, deal: { ...input.deal, settledAt } }).detail).toMatch(/attestation expired/);
    });

    it("a recorded payment that disagrees with the formula", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, deal: { ...input.deal, paymentUsdc: input.deal.paymentUsdc + 1n } }).id).toBe("payment");
    });

    it("USDC that did not reach the seller in full", async () => {
      const f = await fixture();
      const balances = f.balances.map((b) => (b.owner === SELLER ? { ...b, post: b.post - 1n } : b));
      const { input } = await setup();
      const tx = parseTransactionResponse(txJson(f.instructions, balances), "sig");
      expect(failedAt({ ...input, tx }).detail).toMatch(/seller's USDC changed/);
    });

    it("a payment below the seller's minimum", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, deal: { ...input.deal, minProceedsUsdc: input.deal.paymentUsdc + 1n } }).detail).toMatch(
        /below the seller's minimum/,
      );
    });

    it("a logged pool list with one reserve off by a cent", async () => {
      const { input } = await setup();
      const pools = input.loggedPools!.map((p, i) => (i === 0 ? { ...p, reserveUsdCents: p.reserveUsdCents + 1n } : p));
      expect(failedAt({ ...input, loggedPools: pools }).id).toBe("pools");
    });

    it("a logged pool list missing a pool", async () => {
      const { input } = await setup();
      expect(failedAt({ ...input, loggedPools: input.loggedPools!.slice(1) }).id).toBe("pools");
    });
  });

  it("skips every step after the first failure", async () => {
    const { input } = await setup();
    expect(statuses({ ...input, config: { ...input.config, attester: addr(45) } })).toEqual({
      extract: "pass",
      signature: "pass",
      attester: "fail",
      message: "skipped",
      payment: "skipped",
      pools: "skipped",
    });
  });
});

describe("findSettlementTransaction", () => {
  it("skips failed and unrelated transactions and returns the take", async () => {
    const f = await fixture();
    const take = txJson(f.instructions, f.balances);
    const unrelated = txJson(f.instructions.slice(0, 2), []);
    const failed = txJson(f.instructions, f.balances, { err: { InstructionError: [4, { Custom: 6028 }] } });
    const store: Record<string, unknown> = { a: unrelated, b: failed, c: take, d: null };
    const fetched: string[] = [];
    const rpc = {
      getSignaturesForAddress: async () => [
        { signature: "d", failed: false },
        { signature: "a", failed: false },
        { signature: "x", failed: true },
        { signature: "b", failed: false },
        { signature: "c", failed: false },
      ],
      getTransactionJson: async (s: string) => {
        fetched.push(s);
        return store[s] ?? null;
      },
    };
    const tx = await findSettlementTransaction(rpc, PROGRAM_ID, f.dealAddress);
    expect(tx?.signature).toBe("c");
    expect(fetched).toEqual(["d", "a", "b", "c"]); // the known-failed signature is never fetched
  });

  it("returns null when the deal was never taken", async () => {
    const rpc = { getSignaturesForAddress: async () => [], getTransactionJson: async () => null };
    expect(await findSettlementTransaction(rpc, PROGRAM_ID, addr(1))).toBeNull();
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
