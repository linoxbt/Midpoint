import { beforeEach, describe, expect, it } from "vitest";

import { base58Encode } from "@midpoint/core/base58";
import { type AccountData, BID_DISCRIMINATOR, type BidAccount } from "@midpoint/core/solana";

import { memoryRateLimiter } from "@/server/limits";
import { type BidSummary, listBids, resetBidsCache } from "@/server/services/bids";

import { openFilters } from "@/server/services/order-index";

import { encodeBid, matchesFilters, fixtureBid, PROGRAM_ID } from "./support/chain";

const NOW = 1_796_950_000; // between the fixtures' createdAt and expiresAt
const BUYER = fixtureBid("open-named-seller").buyer;
const NAMED = fixtureBid("open-named-seller").allowedSeller!;
const FILLER = fixtureBid("filled").seller;
const STRANGER = "So11111111111111111111111111111111111111112";

function bid(over: Partial<BidAccount>): BidAccount {
  return { ...fixtureBid("open-named-seller"), ...over };
}

const ROWS: { pubkey: string; bid: BidAccount }[] = [
  { pubkey: "Bid11111111111111111111111111111111111111111", bid: bid({ allowedSeller: null, createdAt: 10n }) },
  { pubkey: "Bid12222222222222222222222222222222222222222", bid: bid({ createdAt: 20n }) },
  { pubkey: "Bid13333333333333333333333333333333333333333", bid: { ...fixtureBid("filled"), createdAt: 30n } },
  { pubkey: "Bid14444444444444444444444444444444444444444", bid: bid({ allowedSeller: null, expiresAt: BigInt(NOW - 1), createdAt: 40n }) },
  { pubkey: "Bid15555555555555555555555555555555555555555", bid: bid({ allowedSeller: null, status: "Cancelled", createdAt: 50n }) },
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
          ...ROWS.map((r) => ({ pubkey: r.pubkey, account: account(encodeBid(r.bid)) })),
          { pubkey: "Junk111111111111111111111111111111111111111", account: account(new Uint8Array([1, 2, 3])) },
        ] as { pubkey: string; account: AccountData }[]
      ).filter((r) => matchesFilters(r.account.data, filters));
    },
  };
  return { deps: { programId: PROGRAM_ID, rpc, limiter: memoryRateLimiter(limit, 60_000), nowSecs: () => NOW, logError: () => {} }, calls };
}

const bids = (r: { body: unknown }) => (r.body as { bids: BidSummary[] }).bids;

beforeEach(() => resetBidsCache());

describe("GET /api/bids", () => {
  it("P2: asks the chain only for open Bid accounts without a named seller", async () => {
    const { deps, calls } = makeDeps();
    await listBids(deps, { scope: "open", wallet: null, ip: "1" });
    expect(calls).toEqual([[PROGRAM_ID, openFilters(BID_DISCRIMINATOR)[0]]]);
    expect((calls[0]![1] as { memcmp: { bytes: string } }[])[0]!.memcmp.bytes).toBe(base58Encode(BID_DISCRIMINATOR));
  });

  it("open: lists only open, unexpired bids without a named seller", async () => {
    const { deps } = makeDeps();
    const r = await listBids(deps, { scope: "open", wallet: null, ip: "1" });
    expect(r.status).toBe(200);
    expect(bids(r).map((b) => b.address)).toEqual([ROWS[0]!.pubkey]);
    expect(bids(r)[0]).toMatchObject({ status: "Open", buyer: BUYER, seller: null, paymentUsdc: null });
  });

  it("mine: the buyer sees every bid they placed, newest first, expired marked", async () => {
    const { deps } = makeDeps();
    const rows = bids(await listBids(deps, { scope: "mine", wallet: BUYER, ip: "1" })).filter((b) => b.role === "buyer");
    expect(rows.map((b) => b.address)).toEqual(
      ROWS.filter((x) => x.bid.buyer === BUYER)
        .sort((a, b) => Number(b.bid.createdAt - a.bid.createdAt))
        .map((x) => x.pubkey),
    );
    expect(rows.find((b) => b.address === ROWS[3]!.pubkey)?.status).toBe("Expired");
  });

  it("mine: a named seller and the seller who filled see those bids as seller", async () => {
    const { deps } = makeDeps();
    const named = bids(await listBids(deps, { scope: "mine", wallet: NAMED, ip: "1" }));
    expect(named.map((b) => [b.address, b.role])).toEqual(
      ROWS.filter((x) => x.bid.allowedSeller === NAMED && x.bid.buyer !== NAMED)
        .sort((a, b) => Number(b.bid.createdAt - a.bid.createdAt))
        .map((x) => [x.pubkey, "seller"]),
    );
    resetBidsCache();
    const filler = bids(await listBids(deps, { scope: "mine", wallet: FILLER, ip: "1" }));
    expect(filler).toHaveLength(1);
    expect(filler[0]).toMatchObject({ address: ROWS[2]!.pubkey, role: "seller", status: "Settled", seller: FILLER });
    expect(filler[0]!.paymentUsdc).toBe(fixtureBid("filled").paymentUsdc);

    resetBidsCache();
    expect(bids(await listBids(deps, { scope: "mine", wallet: STRANGER, ip: "1" }))).toEqual([]);
  });

  it("rejects a bad scope or wallet, and rate limits", async () => {
    const { deps } = makeDeps(1);
    expect((await listBids(deps, { scope: "all", wallet: null, ip: "1" })).status).toBe(400);
    expect((await listBids(deps, { scope: "mine", wallet: "nope", ip: "1" })).status).toBe(400);
    expect((await listBids(deps, { scope: "open", wallet: null, ip: "2" })).status).toBe(200);
    expect((await listBids(deps, { scope: "open", wallet: null, ip: "2" })).status).toBe(429);
  });
});

describe("S8: bid wallet lookups have their own per-IP limit", () => {
  it("refuses the uncached lookup past the limit, before any chain read", async () => {
    const { deps, calls } = makeDeps();
    const d = { ...deps, mineLimiter: memoryRateLimiter(1, 60_000) };
    expect((await listBids(d, { scope: "mine", wallet: BUYER, ip: "1" })).status).toBe(200);
    const reads = calls.length;
    const refused = await listBids(d, { scope: "mine", wallet: STRANGER, ip: "1" });
    expect(refused.status).toBe(429);
    expect(calls).toHaveLength(reads);
    expect((await listBids(d, { scope: "mine", wallet: BUYER, ip: "1" })).status).toBe(200);
  });
});
