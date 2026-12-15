import { ed25519 } from "@noble/curves/ed25519.js";
import { Transaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import { keypairSigner } from "@midpoint/core/attest";
import { base58Encode } from "@midpoint/core/base58";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { type EvaluateDeps, mintChecker } from "@midpoint/core/evaluate";
import { fixtureCoinGecko } from "@midpoint/core/fixture-market";
import { ED25519_PROGRAM_ID } from "@midpoint/core/instructions";
import { configPda, dealPda } from "@midpoint/core/pda";
import type { DealAccount } from "@midpoint/core/solana";

import { blinkUrl } from "@/lib/blink";
import { memoryKv, memoryRateLimiter } from "@/server/limits";
import { memoryLog } from "@/server/log";
import { type ActionDeps, actionGet, actionHeaders, actionOptions, actionPost, resetActionCache } from "@/server/services/actions";
import { ACTIONS_JSON } from "@/app/actions.json/route";

import { bodyOf } from "./support/json";
import { encodeConfig, encodeDeal, FakeChain, FIXTURES, fixtureDeal, fixtureMint, PROGRAM_ID } from "./support/chain";

const DEVNET = CLUSTER_INFO.devnet;
const NOW = 1_797_000_000;
const OPEN = fixtureDeal("open-named-buyer");
const NAMED = FIXTURES.deals[0]!.address;
const BUYER = OPEN.allowedBuyer!;
const STRANGER = base58Encode(new Uint8Array(32).fill(77));
const BLOCKHASH = base58Encode(new Uint8Array(32).fill(5));
const APP = "https://midpoint.example";

function harness(opts: { blinkPerMinute?: number; attestPerMinute?: number } = {}) {
  resetActionCache();
  const chain = new FakeChain();
  const seed = new Uint8Array(32).fill(9);
  const signer = keypairSigner(Uint8Array.from([...seed, ...ed25519.getPublicKey(seed)]));
  chain.set(
    configPda(PROGRAM_ID)[0],
    PROGRAM_ID,
    encodeConfig({ admin: STRANGER, attester: signer.publicKey, usdcMint: DEVNET.usdcMint, paused: false, bump: configPda(PROGRAM_ID)[1] }),
  );
  chain.set(NAMED, PROGRAM_ID, encodeDeal(OPEN));
  chain.clockSecs = () => NOW;
  chain.accounts.set(OPEN.tokenMint, fixtureMint("classic-revoked").account);
  const log = memoryLog();
  const evaluator: EvaluateDeps = {
    coingecko: fixtureCoinGecko(),
    checkMint: mintChecker(chain, { usdcMint: DEVNET.usdcMint, token2022Enabled: false }),
  };
  const deps: ActionDeps = {
    cluster: "devnet",
    programId: PROGRAM_ID,
    appUrl: APP,
    attest: {
      cluster: "devnet",
      programId: PROGRAM_ID,
      mode: "fixture",
      rpc: chain,
      evaluator,
      signer,
      log,
      ipLimiter: memoryRateLimiter(opts.attestPerMinute ?? 100, 60_000),
      kv: memoryKv(() => NOW * 1000),
      nowSecs: () => NOW,
      logError: () => {},
    },
    rpc: { getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 100 }) },
    limiter: memoryRateLimiter(opts.blinkPerMinute ?? 100, 60_000),
    logError: () => {},
  };
  /** An open deal any buyer may take, with a minimum the fixture market clears. */
  const addDeal = (dealId: bigint, patch: Partial<DealAccount> = {}) => {
    const [address, bump] = dealPda(PROGRAM_ID, OPEN.seller, dealId);
    chain.set(address, PROGRAM_ID, encodeDeal({ ...OPEN, dealId, bump, allowedBuyer: null, minProceedsUsdc: 1n, ...patch }));
    return address;
  };
  return { deps, log, addDeal, chain };
}

const CORS = (headers: Record<string, string> | undefined) => {
  expect(headers?.["Access-Control-Allow-Origin"]).toBe("*");
  expect(headers?.["X-Action-Version"]).toBe("2.4");
  expect(headers?.["X-Blockchain-Ids"]).toBe("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
};

describe("GET /api/actions/deal/{deal}", () => {
  it("describes an open deal with a take action that asks for the buyer's maximum", async () => {
    const { deps, addDeal } = harness();
    const open = addDeal(5n);
    const res = await actionGet(deps, { deal: open, ip: "1" });
    expect(res.status).toBe(200);
    CORS(res.headers);
    const body = bodyOf(res);
    expect(body.icon).toBe(`${APP}/blink-icon.png`);
    expect(body.label).toBe("Take deal");
    expect(body.disabled).toBeUndefined();
    expect(body.description).toMatch(/SIMULATED TEST DATA/);
    const action = body.links.actions[0];
    expect(action.type).toBe("transaction");
    expect(action.href).toBe(`${APP}/api/actions/deal/${open}?maxPayment={maxPayment}`);
    expect(action.parameters[0]).toMatchObject({ name: "maxPayment", type: "number", required: true });
  });

  it("F-10: disables a reserved deal with a label naming the reservation", async () => {
    const { deps } = harness();
    const body = bodyOf(await actionGet(deps, { deal: NAMED, ip: "1" }));
    expect(body.disabled).toBe(true);
    expect(body.label).toMatch(/^Reserved for /);
    expect(body.links.actions[0].label).toMatch(/^Reserved for /);
    expect(body.error.message).toMatch(/reserved for .*named buyer can take it on Midpoint/);
    expect(body.description).toMatch(/Reserved for/);
  });

  it("B3: judges expiry on the cluster clock, not the server's wall clock", async () => {
    const { deps, chain, addDeal } = harness();
    const deal = addDeal(6n, { expiresAt: BigInt(NOW + 60) });
    chain.clockSecs = () => NOW + 60; // the cluster has reached expiry
    expect(bodyOf(await actionGet(deps, { deal, ip: "1" })).disabled).toBe(true);
    chain.clockSecs = () => NOW + 59;
    expect(bodyOf(await actionGet(deps, { deal, ip: "1" })).disabled).toBeUndefined();
    chain.clockSecs = () => NOW + 60;
    const post = await actionPost(deps, { deal, body: { account: STRANGER }, maxPayment: "1", ip: "1" });
    expect(post.status).toBe(409);
    expect(bodyOf(post).message).toMatch(/expired/);
  });

  it("B3: checks the signed price's freshness on the cluster clock, whatever the wall clock says", async () => {
    for (const skew of [3600, -3600]) {
      const { deps, addDeal } = harness();
      deps.attest.nowSecs = () => NOW + skew; // the server's wall clock is an hour off
      const res = await actionPost(deps, { deal: addDeal(9n), body: { account: STRANGER }, maxPayment: "1", ip: "1" });
      expect(res.status).toBe(200);
      expect(bodyOf(res).transaction).toBeTruthy();
    }
  });

  it("disables settled, cancelled and expired deals with a reason", async () => {
    const { deps, addDeal } = harness();
    for (const [patch, reason] of [
      [{ status: "Settled" }, /already been taken/],
      [{ status: "Cancelled" }, /cancelled/],
      [{ expiresAt: BigInt(NOW) }, /expired/],
    ] as const) {
      const body = bodyOf(await actionGet(deps, { deal: addDeal(BigInt(Math.floor(Math.random() * 1e9)), patch), ip: "1" }));
      expect(body.disabled).toBe(true);
      expect(body.error.message).toMatch(reason);
    }
  });

  it("answers errors as an ActionError with the CORS headers", async () => {
    const { deps } = harness();
    const bad = await actionGet(deps, { deal: "not-an-address", ip: "1" });
    expect(bad.status).toBe(400);
    expect(Object.keys(bodyOf(bad))).toEqual(["message"]);
    CORS(bad.headers);
    expect((await actionGet(deps, { deal: STRANGER, ip: "1" })).status).toBe(404);
  });
});

describe("POST /api/actions/deal/{deal}", () => {
  it("returns the take transaction, unsigned, with the Ed25519 check immediately before take", async () => {
    const { deps, addDeal, log } = harness();
    const deal = addDeal(41n);
    const res = await actionPost(deps, { deal, body: { account: STRANGER }, maxPayment: "1", ip: "1" });
    expect(res.status).toBe(200);
    CORS(res.headers);
    const body = bodyOf(res);
    expect(body.type).toBe("transaction");
    expect(body.message).toMatch(/^You pay 0\.00\d+ USDC for 1,000 tokens\. The signed price expires at \d\d:\d\d:\d\d UTC/);
    const tx = Transaction.from(Buffer.from(body.transaction, "base64"));
    expect(tx.feePayer?.toBase58()).toBe(STRANGER);
    expect(tx.recentBlockhash).toBe(BLOCKHASH);
    expect(tx.signatures.every((s) => s.signature === null)).toBe(true);
    const programs = tx.instructions.map((ix) => ix.programId.toBase58());
    expect(programs).toHaveLength(5);
    expect(programs[3]).toBe(ED25519_PROGRAM_ID);
    expect(programs[4]).toBe(PROGRAM_ID);
    // max_payment_usdc is the u64 after take's discriminator: 1 USDC.
    expect(tx.instructions[4]!.data.readBigUInt64LE(8)).toBe(1_000_000n);
    expect(log.entries).toHaveLength(1); // logged like any attestation
  });

  it("refuses before signing anything when the request or buyer is wrong", async () => {
    const { deps, log } = harness();
    const cases: [unknown, string | null, number, RegExp][] = [
      [{}, "1", 400, /account/],
      [{ account: "nope" }, "1", 400, /account/],
      [{ account: BUYER }, null, 400, /maximum payment/],
      [{ account: BUYER }, "1.0000001", 400, /at most 6 decimal/],
      [{ account: BUYER }, "-3", 400, /maximum payment/],
      [{ account: STRANGER }, "1000", 403, /reserved for another buyer/],
      [{ account: OPEN.seller }, "1000", 403, /reserved for another buyer|seller cannot/],
    ];
    for (const [body, maxPayment, status, message] of cases) {
      const res = await actionPost(deps, { deal: NAMED, body, maxPayment, ip: "1" });
      expect(res.status, JSON.stringify(body)).toBe(status);
      expect(bodyOf(res).message).toMatch(message);
      CORS(res.headers);
    }
    expect(log.entries).toHaveLength(0);
  });

  it("refuses the seller on an open deal, and a closed deal", async () => {
    const { deps, addDeal } = harness();
    const seller = await actionPost(deps, { deal: addDeal(42n), body: { account: OPEN.seller }, maxPayment: "1", ip: "1" });
    expect(seller.status).toBe(403);
    expect(bodyOf(seller).message).toMatch(/seller cannot/);
    const settled = await actionPost(deps, {
      deal: addDeal(43n, { status: "Settled" }),
      body: { account: STRANGER },
      maxPayment: "1",
      ip: "1",
    });
    expect(settled.status).toBe(409);
  });

  it("explains a maximum below the signed payment instead of returning a doomed transaction", async () => {
    const { deps, addDeal } = harness();
    const res = await actionPost(deps, { deal: addDeal(44n), body: { account: STRANGER }, maxPayment: "0.000001", ip: "1" });
    expect(res.status).toBe(422);
    expect(bodyOf(res).message).toMatch(/above your maximum/);
  });

  it("explains a payment below the seller's minimum", async () => {
    const { deps } = harness();
    const res = await actionPost(deps, { deal: NAMED, body: { account: BUYER }, maxPayment: "1000", ip: "1" });
    expect(res.status).toBe(422);
    expect(bodyOf(res).message).toMatch(/below the seller's minimum/);
  });
});

describe("S7: Blink rate limits before RPC", () => {
  it("GET limits RPC reads per IP; an open deal is read afresh, a settled one is reused", async () => {
    const { deps, chain, addDeal } = harness({ blinkPerMinute: 2 });
    // An open deal can change at any moment, so each GET reads it (and counts against the IP).
    expect((await actionGet(deps, { deal: NAMED, ip: "9" })).status).toBe(200);
    expect((await actionGet(deps, { deal: NAMED, ip: "9" })).status).toBe(200);
    expect(chain.reads).toBe(2);
    const reads = chain.reads;
    const limited = await actionGet(deps, { deal: NAMED, ip: "9" });
    expect(limited.status).toBe(429);
    expect(limited.headers?.["retry-after"]).toBeDefined();
    CORS(limited.headers);
    expect(Object.keys(bodyOf(limited))).toEqual(["message"]);
    expect(chain.reads).toBe(reads);
    // A settled deal never changes: read once, then answered from the cache without a read or an IP charge.
    const settled = addDeal(1007n, { status: "Settled" });
    expect((await actionGet(deps, { deal: settled, ip: "10" })).status).toBe(200);
    const afterSettledRead = chain.reads;
    for (let i = 0; i < 5; i++) expect(bodyOf(await actionGet(deps, { deal: settled, ip: "10" })).disabled).toBe(true);
    expect(chain.reads).toBe(afterSettledRead);
  });

  it("GET reports a deal taken right after it was served as open", async () => {
    const { deps, chain, addDeal } = harness();
    const deal = addDeal(8n);
    expect(bodyOf(await actionGet(deps, { deal, ip: "1" })).disabled).toBeFalsy();
    const [, bump] = dealPda(PROGRAM_ID, OPEN.seller, 8n);
    chain.set(deal, PROGRAM_ID, encodeDeal({ ...OPEN, dealId: 8n, bump, allowedBuyer: null, status: "Settled" }));
    const after = bodyOf(await actionGet(deps, { deal, ip: "1" }));
    expect(after.disabled).toBe(true);
    expect(after.error?.message).toMatch(/already been taken/);
  });

  it("concurrent GETs for one deal share one RPC read", async () => {
    const { deps, chain } = harness();
    await Promise.all(Array.from({ length: 10 }, (_, i) => actionGet(deps, { deal: NAMED, ip: String(i) })));
    expect(chain.reads).toBe(1);
  });

  it("POST is limited per IP before the deal is read", async () => {
    const { deps, chain, addDeal } = harness({ blinkPerMinute: 1 });
    const deal = addDeal(51n);
    expect((await actionPost(deps, { deal, body: { account: STRANGER }, maxPayment: "1", ip: "5" })).status).toBe(200);
    const reads = chain.reads;
    const res = await actionPost(deps, { deal, body: { account: STRANGER }, maxPayment: "1", ip: "5" });
    expect(res.status).toBe(429);
    CORS(res.headers);
    expect(chain.reads).toBe(reads);
  });

  it("budgets attestations per IP and deal, so one busy deal behind a proxy does not block others", async () => {
    const { deps, addDeal } = harness({ attestPerMinute: 1 });
    const a = addDeal(61n);
    const b = addDeal(62n);
    expect((await actionPost(deps, { deal: a, body: { account: STRANGER }, maxPayment: "1", ip: "proxy" })).status).toBe(200);
    expect((await actionPost(deps, { deal: b, body: { account: STRANGER }, maxPayment: "1", ip: "proxy" })).status).toBe(200);
  });

  it("F-10: ignores unknown body fields but still validates the account", async () => {
    const { deps, addDeal } = harness();
    const res = await actionPost(deps, { deal: addDeal(71n), body: { account: STRANGER, admin: true, extra: { x: 1 } }, maxPayment: "1", ip: "1" });
    expect(res.status).toBe(200);
    const bad = await actionPost(deps, { deal: addDeal(72n), body: { account: "nope", admin: true }, maxPayment: "1", ip: "1" });
    expect(bad.status).toBe(400);
    expect(bodyOf(bad).message).toMatch(/account must be/);
  });
});

describe("OPTIONS, actions.json and links", () => {
  it("answers the preflight with the Actions CORS headers", () => {
    const res = actionOptions(actionHeaders("devnet"));
    expect(res.status).toBe(204);
    CORS(res.headers);
  });

  it("F-10: advertises only the methods that have handlers (no PUT)", () => {
    const headers = actionHeaders("devnet");
    const methods = Object.entries(headers).filter(([k]) => k.toLowerCase() === "access-control-allow-methods");
    expect(methods).toEqual([["Access-Control-Allow-Methods", "GET,POST,OPTIONS"]]);
  });

  it("maps deal pages to the Actions API", () => {
    expect(ACTIONS_JSON).toEqual({ rules: [{ pathPattern: "/d/*", apiPath: "/api/actions/deal/*" }] });
  });

  it("builds a dial.to Blink link, with the cluster off mainnet", () => {
    expect(blinkUrl(`${APP}/`, "D", "devnet")).toBe(
      `https://dial.to/?action=solana-action%3A${encodeURIComponent(`${APP}/api/actions/deal/D`)}&cluster=devnet`,
    );
    expect(blinkUrl(APP, "D", "mainnet-beta")).not.toContain("cluster");
  });
});
