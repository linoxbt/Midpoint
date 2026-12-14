import { describe, expect, it } from "vitest";

import { base58Decode } from "@midpoint/core/base58";
import { BID_DISCRIMINATOR, DEAL_DISCRIMINATOR, decodeBid, decodeDeal } from "@midpoint/core/solana";

import { mineFilters, ORDER_LAYOUT, openFilters, ReadCache } from "@/server/services/order-index";

import { encodeBid, encodeDeal, FIXTURES, fixtureBid, fixtureDeal, matchesFilters } from "./support/chain";

const at = (data: Uint8Array, offset: number, len: number) => data.slice(offset, offset + len);
const key = (k: string) => base58Decode(k);

/** Accounts encoded by the program itself (programs/midpoint/tests/core_fixtures.rs). */
const programBytes = (list: { name: string; dataBase64: string }[], name: string) =>
  new Uint8Array(Buffer.from(list.find((x) => x.name === name)!.dataBase64, "base64"));
const STATUSES = ["Open", "Settled", "Cancelled"];

describe("P2: the memcmp offsets match the program's account layout", () => {
  it("Deal: owner, option tag, named buyer, status and settled buyer (both option cases)", () => {
    for (const name of ["open-named-buyer", "settled"]) {
      const data = programBytes(FIXTURES.deals, name);
      const d = decodeDeal(data);
      const some = d.allowedBuyer === null ? 0 : 1;
      expect(data[ORDER_LAYOUT.version]).toBe(1);
      expect(at(data, ORDER_LAYOUT.owner, 32)).toEqual(key(d.seller));
      expect(data[ORDER_LAYOUT.optionTag]).toBe(some);
      if (some) expect(at(data, ORDER_LAYOUT.allowed, 32)).toEqual(key(d.allowedBuyer!));
      expect(data[ORDER_LAYOUT.status[some]]).toBe(STATUSES.indexOf(d.status));
      expect(at(data, ORDER_LAYOUT.counterparty[some], 32)).toEqual(key(d.buyer));
    }
    expect(FIXTURES.deals.map((x) => x.expected.allowedBuyer === null).sort()).toEqual([false, true]);
  });

  it("Bid: the same offsets (both option cases)", () => {
    for (const name of ["open-named-seller", "filled"]) {
      const data = programBytes(FIXTURES.bids, name);
      const b = decodeBid(data);
      const some = b.allowedSeller === null ? 0 : 1;
      expect(data[ORDER_LAYOUT.version]).toBe(1);
      expect(at(data, ORDER_LAYOUT.owner, 32)).toEqual(key(b.buyer));
      expect(data[ORDER_LAYOUT.optionTag]).toBe(some);
      if (some) expect(at(data, ORDER_LAYOUT.allowed, 32)).toEqual(key(b.allowedSeller!));
      expect(data[ORDER_LAYOUT.status[some]]).toBe(STATUSES.indexOf(b.status));
      expect(at(data, ORDER_LAYOUT.counterparty[some], 32)).toEqual(key(b.seller));
    }
  });

  it("the filters select exactly the rows each scope shows", () => {
    const named = fixtureDeal("open-named-buyer");
    const settled = fixtureDeal("settled");
    const open = encodeDeal({ ...named, allowedBuyer: null, status: "Open" });
    const namedOpen = programBytes(FIXTURES.deals, "open-named-buyer");
    const cancelled = encodeDeal({ ...named, allowedBuyer: null, status: "Cancelled" });
    const [openF] = openFilters(DEAL_DISCRIMINATOR);
    expect([open, namedOpen, cancelled].map((d) => matchesFilters(d, openF!))).toEqual([true, false, false]);
    expect(matchesFilters(encodeBid({ ...fixtureBid("filled"), status: "Open" }), openF!)).toBe(false); // a Bid is not a Deal

    const settledData = programBytes(FIXTURES.deals, "settled");
    expect(mineFilters(DEAL_DISCRIMINATOR, settled.buyer).map((f) => matchesFilters(settledData, f))).toEqual([false, false, true, false]);
    expect(mineFilters(DEAL_DISCRIMINATOR, settled.seller).map((f) => matchesFilters(settledData, f))).toEqual([true, false, false, false]);
    expect(mineFilters(DEAL_DISCRIMINATOR, named.allowedBuyer!).map((f) => matchesFilters(namedOpen, f))).toEqual([
      false,
      true,
      false,
      false,
    ]);
    const filled = programBytes(FIXTURES.bids, "filled");
    const bid = fixtureBid("filled");
    expect(mineFilters(BID_DISCRIMINATOR, bid.buyer).map((f) => matchesFilters(filled, f))).toEqual([true, false, false, false]);
    expect(mineFilters(BID_DISCRIMINATOR, bid.seller).map((f) => matchesFilters(filled, f))).toEqual([false, false, true, false]);
    const namedSeller = fixtureBid("open-named-seller").allowedSeller!;
    expect(
      mineFilters(BID_DISCRIMINATOR, namedSeller).map((f) => matchesFilters(programBytes(FIXTURES.bids, "open-named-seller"), f)),
    ).toEqual([false, true, false, false]);
  });
});

describe("P2: ReadCache", () => {
  it("shares a read, expires it, forgets failures and stays bounded", async () => {
    const cache = new ReadCache<number>(2);
    let loads = 0;
    const load = async () => ++loads;
    await Promise.all([cache.get("a", 100, load, 0), cache.get("a", 100, load, 50)]);
    expect(loads).toBe(1);
    await cache.get("a", 100, load, 100);
    expect(loads).toBe(2);
    await expect(cache.get("b", 100, () => Promise.reject(new Error("x")), 0)).rejects.toThrow();
    await Promise.resolve();
    await cache.get("b", 100, load, 1);
    expect(loads).toBe(3);
    await cache.get("c", 100, load, 101);
    await cache.get("d", 100, load, 102);
    await cache.get("c", 100, load, 103);
    expect(loads).toBe(5);
  });
});
