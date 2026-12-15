import { beforeEach, describe, expect, it } from "vitest";

import { base58Encode } from "@midpoint/core/base58";
import { type AccountData, DEAL_DISCRIMINATOR, type DealAccount } from "@midpoint/core/solana";

import { memoryRateLimiter } from "@/server/limits";
import { type DealSummary, listDeals, resetDealsCache } from "@/server/services/deals";
import { ListReadGate, mineFilters, openFilters } from "@/server/services/order-index";
import { ServerRpc } from "@/server/rpc";
import { RpcError } from "@midpoint/core/solana";

import { encodeDeal, matchesFilters, fixtureDeal, PROGRAM_ID } from "./support/chain";

const NOW = 1_796_950_000; // between the fixtures' createdAt and expiresAt
const SELLER = fixtureDeal("open-named-buyer").seller;
const NAMED = fixtureDeal("open-named-buyer").allowedBuyer!;
const BUYER = fixtureDeal("settled").buyer;
const STRANGER = "So11111111111111111111111111111111111111112";

function deal(over: Partial<DealAccount>): DealAccount {
  return { ...fixtureDeal("open-named-buyer"), ...over };
}

const ROWS: { pubkey: string; deal: DealAccount }[] = [
  { pubkey: "Dea11111111111111111111111111111111111111111", deal: deal({ allowedBuyer: null, createdAt: 10n }) },
  { pubkey: "Dea12222222222222222222222222222222222222222", deal: deal({ createdAt: 20n }) },
  { pubkey: "Dea13333333333333333333333333333333333333333", deal: { ...fixtureDeal("settled"), createdAt: 30n } },
  {
    pubkey: "Dea14444444444444444444444444444444444444444",
    deal: deal({ allowedBuyer: null, expiresAt: BigInt(NOW - 1), createdAt: 40n }),
  },
  { pubkey: "Dea15555555555555555555555555555555555555555", deal: deal({ allowedBuyer: null, status: "Cancelled", createdAt: 50n }) },
];

function account(data: Uint8Array): AccountData {
  return { owner: PROGRAM_ID, lamports: 1n, executable: false, data };
}

function makeDeps(limit = 100) {
  const calls: unknown[][] = [];
  const rpc = {
    getProgramAccounts: async (programId: string, filters: unknown[]) => {
      calls.push([programId, filters]);
      return (
        [
          ...ROWS.map((r) => ({ pubkey: r.pubkey, account: account(encodeDeal(r.deal)) })),
          // A malformed account is skipped, not fatal.
          { pubkey: "Junk111111111111111111111111111111111111111", account: account(new Uint8Array([1, 2, 3])) },
        ] as { pubkey: string; account: AccountData }[]
      ).filter((r) => matchesFilters(r.account.data, filters));
    },
  };
  return { deps: { programId: PROGRAM_ID, rpc, limiter: memoryRateLimiter(limit, 60_000), nowSecs: () => NOW, logError: () => {} }, calls };
}

const deals = (r: { body: unknown }) => (r.body as { deals: DealSummary[] }).deals;

beforeEach(() => resetDealsCache());

describe("GET /api/deals", () => {
  it("P2: asks the chain only for open Deal accounts without a named buyer", async () => {
    const { deps, calls } = makeDeps();
    await listDeals(deps, { scope: "open", wallet: null, ip: "1" });
    expect(calls).toEqual([[PROGRAM_ID, openFilters(DEAL_DISCRIMINATOR)[0]]]);
    const filters = calls[0]![1] as { memcmp: { offset: number; bytes: string } }[];
    expect(filters[0]).toEqual({ memcmp: { offset: 0, bytes: base58Encode(DEAL_DISCRIMINATOR) } });
    expect(filters.map((f) => f.memcmp.offset)).toEqual([0, 8, 49, 149]);
  });

  it("P2: scope=mine reads only the wallet's deals, in four filtered reads", async () => {
    const { deps, calls } = makeDeps();
    await listDeals(deps, { scope: "mine", wallet: SELLER, ip: "1" });
    expect(calls).toHaveLength(4);
    expect(calls.map((c) => c[1])).toEqual(mineFilters(DEAL_DISCRIMINATOR, SELLER));
  });

  it("P2: concurrent requests share one read, and the answer says when it is truncated", async () => {
    const many = Array.from({ length: 205 }, (_, i) => ({
      pubkey: base58Encode(
        Uint8Array.from({ length: 32 }, (_, j) => (j === 0 ? 7 : j === 1 ? i % 256 : j === 2 ? 1 + Math.floor(i / 256) : 3)),
      ),
      account: account(encodeDeal(deal({ allowedBuyer: null, createdAt: BigInt(i) }))),
    }));
    let reads = 0;
    const rpc = {
      getProgramAccounts: async (_p: string, filters: unknown[]) => {
        reads++;
        await new Promise((r) => setTimeout(r, 5));
        return many.filter((r) => matchesFilters(r.account.data, filters));
      },
    };
    const deps = { ...makeDeps().deps, rpc };
    const answers = await Promise.all([1, 2, 3].map(() => listDeals(deps, { scope: "open", wallet: null, ip: "1" })));
    expect(reads).toBe(1);
    const body = answers[0]!.body as { deals: DealSummary[]; truncated: boolean };
    expect(body.deals).toHaveLength(200);
    expect(body.truncated).toBe(true);
    expect(body.deals[0]!.createdAt).toBe(204n);
    resetDealsCache();
    const small = await listDeals(makeDeps().deps, { scope: "open", wallet: null, ip: "1" });
    expect((small.body as { truncated: boolean }).truncated).toBe(false);
  });

  it("open: lists only open, unexpired deals without a named buyer", async () => {
    const { deps } = makeDeps();
    const r = await listDeals(deps, { scope: "open", wallet: null, ip: "1" });
    expect(r.status).toBe(200);
    expect(deals(r).map((d) => d.address)).toEqual([ROWS[0]!.pubkey]);
    expect(deals(r)[0]).toMatchObject({ status: "Open", seller: SELLER, paymentUsdc: null, buyer: null });
  });

  it("mine: seller sees every deal they made, newest first, expired marked", async () => {
    const { deps } = makeDeps();
    const r = await listDeals(deps, { scope: "mine", wallet: SELLER, ip: "1" });
    const rows = deals(r).filter((d) => d.role === "seller");
    expect(rows.map((d) => d.address)).toEqual(
      ROWS.filter((x) => x.deal.seller === SELLER)
        .sort((a, b) => Number(b.deal.createdAt - a.deal.createdAt))
        .map((x) => x.pubkey),
    );
    expect(rows.find((d) => d.address === ROWS[3]!.pubkey)?.status).toBe("Expired");
  });

  it("mine: a named buyer and a settled buyer see their deals as buyer", async () => {
    const { deps } = makeDeps();
    const named = deals(await listDeals(deps, { scope: "mine", wallet: NAMED, ip: "1" }));
    expect(named.map((d) => [d.address, d.role])).toContainEqual([ROWS[1]!.pubkey, "buyer"]);
    const bought = deals(await listDeals(deps, { scope: "mine", wallet: BUYER, ip: "1" }));
    const settled = bought.find((d) => d.address === ROWS[2]!.pubkey);
    expect(settled).toMatchObject({ role: "buyer", status: "Settled", buyer: BUYER });
    expect(settled?.paymentUsdc).toBe(fixtureDeal("settled").paymentUsdc);
  });

  it("mine: a stranger sees nothing", async () => {
    const { deps } = makeDeps();
    expect(deals(await listDeals(deps, { scope: "mine", wallet: STRANGER, ip: "1" }))).toEqual([]);
  });

  it("rejects a bad scope or wallet", async () => {
    const { deps } = makeDeps();
    expect((await listDeals(deps, { scope: "all", wallet: null, ip: "1" })).status).toBe(400);
    expect((await listDeals(deps, { scope: "mine", wallet: "nope", ip: "1" })).status).toBe(400);
    expect((await listDeals(deps, { scope: "mine", wallet: null, ip: "1" })).status).toBe(400);
  });

  it("reuses one chain read per scope for a short while", async () => {
    const { deps, calls } = makeDeps();
    await listDeals(deps, { scope: "open", wallet: null, ip: "1" });
    await listDeals(deps, { scope: "open", wallet: null, ip: "2" });
    expect(calls).toHaveLength(1);
    await listDeals(deps, { scope: "mine", wallet: SELLER, ip: "1" });
    await listDeals(deps, { scope: "mine", wallet: SELLER, ip: "1" });
    expect(calls).toHaveLength(5);
  });

  it("rate limits per IP", async () => {
    const { deps } = makeDeps(1);
    expect((await listDeals(deps, { scope: "open", wallet: null, ip: "1" })).status).toBe(200);
    expect((await listDeals(deps, { scope: "open", wallet: null, ip: "1" })).status).toBe(429);
    expect((await listDeals(deps, { scope: "open", wallet: null, ip: "2" })).status).toBe(200);
  });

  it("reports an RPC failure as an error, not a crash", async () => {
    const { deps } = makeDeps();
    const r = await listDeals(
      { ...deps, rpc: { getProgramAccounts: async () => Promise.reject(new Error("down")) } },
      { scope: "open", wallet: null, ip: "1" },
    );
    expect(r.status).toBeGreaterThanOrEqual(500);
  });
});

describe("S8: wallet lookups and list reads are bounded", () => {
  const WALLETS = [SELLER, NAMED, BUYER, STRANGER];

  it("scope=mine has its own lower per-IP limit, charged only on a cache miss", async () => {
    const { deps, calls } = makeDeps();
    const d = { ...deps, mineLimiter: memoryRateLimiter(2, 60_000) };
    expect((await listDeals(d, { scope: "mine", wallet: WALLETS[0]!, ip: "1" })).status).toBe(200);
    expect((await listDeals(d, { scope: "mine", wallet: WALLETS[1]!, ip: "1" })).status).toBe(200);
    const third = await listDeals(d, { scope: "mine", wallet: WALLETS[2]!, ip: "1" });
    expect(third.status).toBe(429);
    expect(third.headers?.["retry-after"]).toBeDefined();
    expect(calls).toHaveLength(8); // two wallets, four reads each; the third read nothing
    // A cached wallet is still served, uncharged; another IP has its own budget; open is unaffected.
    expect((await listDeals(d, { scope: "mine", wallet: WALLETS[0]!, ip: "1" })).status).toBe(200);
    expect((await listDeals(d, { scope: "mine", wallet: WALLETS[2]!, ip: "2" })).status).toBe(200);
    expect((await listDeals(d, { scope: "open", wallet: null, ip: "1" })).status).toBe(200);
  });

  it("at most N chain reads run at once; a read that cannot start in time is a 503 with Retry-After", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { deps } = makeDeps();
    let running = 0;
    let peak = 0;
    const slow = {
      getProgramAccounts: async (p: string, f: unknown[]) => {
        running++;
        peak = Math.max(peak, running);
        await gate;
        running--;
        return deps.rpc.getProgramAccounts(p, f);
      },
    };
    const d = { ...deps, rpc: slow, gate: new ListReadGate(1, 30, 5) };
    const first = listDeals(d, { scope: "open", wallet: null, ip: "1" });
    await new Promise((r) => setTimeout(r, 0));
    const second = await listDeals(d, { scope: "mine", wallet: SELLER, ip: "2" });
    expect(second.status).toBe(503);
    expect((second.body as { error: { code: string } }).error.code).toBe("ListBusy");
    expect(second.headers?.["retry-after"]).toBe("2");
    release();
    expect((await first).status).toBe(200);
    expect(peak).toBe(1);
    // Once the slot is free the same read goes through.
    expect((await listDeals(d, { scope: "mine", wallet: SELLER, ip: "2" })).status).toBe(200);
  });

  it("queued reads start in order as slots free up, and a full queue is refused at once", async () => {
    const g = new ListReadGate(1, 1_000, 1);
    const order: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const a = g.run(async () => {
      await hold;
      order.push("a");
    });
    const b = g.run(async () => void order.push("b"));
    await expect(g.run(async () => "c")).rejects.toMatchObject({ status: 503, code: "ListBusy" });
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["a", "b"]);
    expect(g.running).toBe(0);
  });

  it("stops reading a getProgramAccounts answer larger than the cap", async () => {
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }) + " ".repeat(5_000);
    const stream = (text: string) =>
      new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < text.length; i += 512) c.enqueue(new TextEncoder().encode(text.slice(i, i + 512)));
            c.close();
          },
        }),
      );
    const rpc = new ServerRpc("https://rpc.example/?api-key=secret", { fetch: async () => stream(big), maxBytes: 1_000 });
    const err = await rpc.getProgramAccounts(PROGRAM_ID, []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect(String((err as Error).message)).toMatch(/too large/);
    expect(String((err as Error).message)).not.toContain("secret");

    const row = { pubkey: "Dea11111111111111111111111111111111111111111", account: { owner: PROGRAM_ID, lamports: 1, executable: false, data: ["AQID", "base64"] } };
    const ok = new ServerRpc("https://rpc.example", { fetch: async () => stream(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [row] })) });
    const rows = await ok.getProgramAccounts(PROGRAM_ID, []);
    expect(rows).toHaveLength(1);
    expect([...rows[0]!.account.data]).toEqual([1, 2, 3]);
  });
});
