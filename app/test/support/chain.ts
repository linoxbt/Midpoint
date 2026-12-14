/**
 * A fake chain for service tests: accounts in a map, plus encoders for the
 * program's Config, Deal and Bid accounts. The encoders are checked byte for byte
 * against accounts the real program wrote (packages/core/test/fixtures).
 */
import { base58Decode } from "@midpoint/core/base58";
import { accountDiscriminator, type AccountData, type BidAccount, type DealAccount, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { CLOCK_SYSVAR, clockAccount } from "@/server/rpc";

import accounts from "../../../packages/core/test/fixtures/accounts.json" with { type: "json" };

export const FIXTURES = accounts;
export const PROGRAM_ID = accounts.programId;

class Writer {
  private readonly parts: number[] = [];
  bytes(b: Uint8Array): this {
    this.parts.push(...b);
    return this;
  }
  u8(v: number): this {
    this.parts.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v).u8(v >> 8);
  }
  u64(v: bigint): this {
    for (let i = 0n; i < 8n; i++) this.parts.push(Number((BigInt.asUintN(64, v) >> (8n * i)) & 0xffn));
    return this;
  }
  i64(v: bigint): this {
    return this.u64(BigInt.asUintN(64, v));
  }
  u128(v: bigint): this {
    return this.u64(v & ((1n << 64n) - 1n)).u64(v >> 64n);
  }
  key(k: string): this {
    return this.bytes(base58Decode(k));
  }
  done(len?: number): Uint8Array {
    const out = new Uint8Array(Math.max(len ?? 0, this.parts.length));
    out.set(this.parts);
    return out;
  }
}

const DEAL_LEN = Buffer.from(accounts.deals[0]!.dataBase64, "base64").length;
const STATUS = { Open: 0, Settled: 1, Cancelled: 2 } as const;

/**
 * A Config account. Without attesterActivatesAt it has the layout written
 * before migrate_config (no pending fields); with it, the current layout.
 */
export function encodeConfig(c: {
  admin: string;
  attester: string;
  usdcMint: string;
  paused: boolean;
  bump: number;
  pendingAttester?: string | null;
  attesterActivatesAt?: bigint | string;
  pendingAdmin?: string | null;
}): Uint8Array {
  const w = new Writer()
    .bytes(accountDiscriminator("Config"))
    .key(c.admin)
    .key(c.attester)
    .key(c.usdcMint)
    .u8(c.paused ? 1 : 0)
    .u8(c.bump);
  if (c.attesterActivatesAt === undefined) return w.done();
  const zero = "11111111111111111111111111111111";
  return w
    .key(c.pendingAttester ?? zero)
    .i64(BigInt(c.attesterActivatesAt))
    .key(c.pendingAdmin ?? zero)
    .done();
}

export function encodeDeal(d: DealAccount): Uint8Array {
  const w = new Writer().bytes(accountDiscriminator("Deal")).u8(d.version).key(d.seller).u64(d.dealId);
  if (d.allowedBuyer === null) w.u8(0);
  else w.u8(1).key(d.allowedBuyer);
  return w
    .key(d.tokenMint)
    .key(d.tokenProgram)
    .u8(d.tokenDecimals)
    .u64(d.tokenAmount)
    .u64(d.minProceedsUsdc)
    .u16(d.discountBps)
    .i64(d.createdAt)
    .i64(d.expiresAt)
    .u8(STATUS[d.status])
    .key(d.buyer)
    .u64(d.paymentUsdc)
    .u128(d.priceUsdE18)
    .bytes(d.attestationDigest)
    .i64(d.settledAt)
    .u8(d.bump)
    .u8(d.vaultBump)
    .done(DEAL_LEN);
}

/** The fixture deal's decoded fields, as a DealAccount. */
export function fixtureDeal(name: string): DealAccount {
  const e = accounts.deals.find((d) => d.name === name)!.expected;
  return {
    version: e.version,
    seller: e.seller,
    dealId: BigInt(e.dealId),
    allowedBuyer: e.allowedBuyer,
    tokenMint: e.tokenMint,
    tokenProgram: e.tokenProgram,
    tokenDecimals: e.tokenDecimals,
    tokenAmount: BigInt(e.tokenAmount),
    minProceedsUsdc: BigInt(e.minProceedsUsdc),
    discountBps: e.discountBps,
    createdAt: BigInt(e.createdAt),
    expiresAt: BigInt(e.expiresAt),
    status: e.status as DealAccount["status"],
    buyer: e.buyer,
    paymentUsdc: BigInt(e.paymentUsdc),
    priceUsdE18: BigInt(e.priceUsdE18),
    attestationDigest: Uint8Array.from(Buffer.from(e.attestationDigestHex, "hex")),
    settledAt: BigInt(e.settledAt),
    bump: e.bump,
    vaultBump: e.vaultBump,
  };
}

export function encodeBid(b: BidAccount): Uint8Array {
  const w = new Writer().bytes(accountDiscriminator("Bid")).u8(b.version).key(b.buyer).u64(b.bidId);
  if (b.allowedSeller === null) w.u8(0);
  else w.u8(1).key(b.allowedSeller);
  return w
    .key(b.tokenMint)
    .key(b.tokenProgram)
    .u8(b.tokenDecimals)
    .u64(b.tokenAmount)
    .u64(b.maxPaymentUsdc)
    .u16(b.discountBps)
    .i64(b.createdAt)
    .i64(b.expiresAt)
    .u8(STATUS[b.status])
    .key(b.seller)
    .u64(b.paymentUsdc)
    .u128(b.priceUsdE18)
    .bytes(b.attestationDigest)
    .i64(b.settledAt)
    .u8(b.bump)
    .u8(b.vaultBump)
    .done(DEAL_LEN);
}

/** The fixture bid's decoded fields, as a BidAccount. */
export function fixtureBid(name: string): BidAccount {
  const e = accounts.bids.find((d) => d.name === name)!.expected;
  return {
    version: e.version,
    buyer: e.buyer,
    bidId: BigInt(e.bidId),
    allowedSeller: e.allowedSeller,
    tokenMint: e.tokenMint,
    tokenProgram: e.tokenProgram,
    tokenDecimals: e.tokenDecimals,
    tokenAmount: BigInt(e.tokenAmount),
    maxPaymentUsdc: BigInt(e.maxPaymentUsdc),
    discountBps: e.discountBps,
    createdAt: BigInt(e.createdAt),
    expiresAt: BigInt(e.expiresAt),
    status: e.status as BidAccount["status"],
    seller: e.seller,
    paymentUsdc: BigInt(e.paymentUsdc),
    priceUsdE18: BigInt(e.priceUsdE18),
    attestationDigest: Uint8Array.from(Buffer.from(e.attestationDigestHex, "hex")),
    settledAt: BigInt(e.settledAt),
    bump: e.bump,
    vaultBump: e.vaultBump,
  };
}

export function fixtureMint(name: string): { address: string; account: AccountData } {
  const m = accounts.mints.find((x) => x.name === name)!;
  return {
    address: m.address,
    account: { owner: m.owner, lamports: 1_461_600n, executable: false, data: Uint8Array.from(Buffer.from(m.dataBase64, "base64")) },
  };
}

export class FakeChain {
  readonly accounts = new Map<string, AccountData>();
  reads = 0;
  fail: Error | null = null;
  /** The cluster clock the Clock sysvar reports; null for a cluster that has none. */
  clockSecs: (() => number) | null = () => Math.floor(Date.now() / 1000);

  set(address: string, owner: string, data: Uint8Array): void {
    this.accounts.set(address, { owner, lamports: 1_000_000n, executable: false, data });
  }

  async getAccountInfo(address: string): Promise<AccountData | null> {
    this.reads++;
    if (this.fail) throw this.fail;
    return this.accounts.get(address) ?? null;
  }

  /** One read, like the RPC call: every address in one round trip. */
  async getMultipleAccounts(addresses: readonly string[]): Promise<(AccountData | null)[]> {
    this.reads++;
    if (this.fail) throw this.fail;
    return addresses.map((a) => {
      if (a === CLOCK_SYSVAR) return this.clockSecs ? clockAccount(this.clockSecs()) : null;
      return this.accounts.get(a) ?? null;
    });
  }
}

export { SPL_TOKEN_PROGRAM_ID };

/** What an RPC node does with getProgramAccounts memcmp filters (base58 bytes at an offset). */
export function matchesFilters(data: Uint8Array, filters: unknown[]): boolean {
  return filters.every((f) => {
    const m = (f as { memcmp?: { offset: number; bytes: string } }).memcmp;
    if (!m) return true;
    const want = base58Decode(m.bytes);
    if (m.offset + want.length > data.length) return false;
    return want.every((b, i) => data[m.offset + i] === b);
  });
}
