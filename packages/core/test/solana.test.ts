import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  type AccountData,
  accountDiscriminator,
  activeAttester,
  base64ToBytes,
  checkMintRules,
  CONFIG_LEN,
  CONFIG_V1_LEN,
  decodeBid,
  decodeConfig,
  decodeDeal,
  parseMint,
  SolanaRpc,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "../src/solana";

/** Accounts written by programs/midpoint/tests/core_fixtures.rs, with Rust's own reading of each. */
interface Fixture<E> {
  name: string;
  address: string;
  owner: string;
  dataBase64: string;
  expected: E;
}
const fixtures = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/accounts.json", import.meta.url)), "utf8"),
) as {
  usdcMint: string;
  mints: Fixture<{
    mintAuthority: string | null;
    freezeAuthority: string | null;
    decimals: number;
    supply: string;
    isInitialized: boolean;
    extensions: number[];
  }>[];
  deals: Fixture<Record<string, unknown>>[];
  bids: Fixture<Record<string, unknown>>[];
  config: Fixture<{
    admin: string;
    attester: string;
    usdcMint: string;
    paused: boolean;
    bump: number;
    pendingAttester: string;
    attesterActivatesAt: string;
    pendingAdmin: string;
  }>;
};

function account(f: Fixture<unknown>): AccountData {
  return { owner: f.owner, lamports: 1n, executable: false, data: base64ToBytes(f.dataBase64) };
}

function mintFixture(name: string) {
  const f = fixtures.mints.find((m) => m.name === name);
  if (!f) throw new Error(`no fixture ${name}`);
  return f;
}

describe("parseMint matches the token programs (accounts from LiteSVM)", () => {
  it.each(fixtures.mints.map((m) => [m.name, m] as const))("%s", (_name, f) => {
    const m = parseMint(f.owner, base64ToBytes(f.dataBase64));
    expect(m.program).toBe(f.owner === SPL_TOKEN_PROGRAM_ID ? "spl-token" : "token-2022");
    expect(m.mintAuthority).toBe(f.expected.mintAuthority);
    expect(m.freezeAuthority).toBe(f.expected.freezeAuthority);
    expect(m.decimals).toBe(f.expected.decimals);
    expect(m.supply.toString()).toBe(f.expected.supply);
    expect(m.isInitialized).toBe(f.expected.isInitialized);
    expect(m.extensions).toEqual(f.expected.extensions);
  });

  it("rejects non-token owners and malformed data", () => {
    expect(() => parseMint("11111111111111111111111111111111", new Uint8Array(82))).toThrow(/not a token program/);
    expect(() => parseMint(SPL_TOKEN_PROGRAM_ID, new Uint8Array(81))).toThrow(/too short/);
    expect(() => parseMint(SPL_TOKEN_PROGRAM_ID, new Uint8Array(83))).toThrow(/82 bytes/);
    const t22 = base64ToBytes(mintFixture("token2022-metadata").dataBase64);
    const badType = t22.slice();
    badType[165] = 2; // AccountType::Account
    expect(() => parseMint(TOKEN_2022_PROGRAM_ID, badType)).toThrow(/not a mint/);
    const overrun = t22.slice(0, 170);
    expect(() => parseMint(TOKEN_2022_PROGRAM_ID, overrun)).toThrow(/overruns/);
  });
});

describe("checkMintRules (guard 4) mirrors the program", () => {
  const opts = { usdcMint: fixtures.usdcMint, token2022Enabled: true };
  const cases: [string, boolean, string | null][] = [
    ["classic-revoked", true, null],
    ["classic-mint-authority", false, "MintAuthorityActive"], // S5
    ["classic-freeze-authority", false, "FreezeAuthorityActive"], // S6
    ["classic-13-decimals", false, "UnsupportedDecimals"],
    ["token2022-metadata", true, null],
    ["token2022-transfer-fee", false, "UnsupportedTokenExtension"],
  ];
  it.each(cases)("%s", (name, ok, code) => {
    const f = mintFixture(name);
    const r = checkMintRules(f.address, account(f), opts);
    expect(r.ok).toBe(ok);
    if (!r.ok) expect(r.code).toBe(code);
  });

  it("S5: active mint authority is rejected", () => {
    const f = mintFixture("classic-mint-authority");
    expect(checkMintRules(f.address, account(f), opts)).toMatchObject({ ok: false, code: "MintAuthorityActive" });
  });

  it("S6: active freeze authority is rejected", () => {
    const f = mintFixture("classic-freeze-authority");
    expect(checkMintRules(f.address, account(f), opts)).toMatchObject({ ok: false, code: "FreezeAuthorityActive" });
  });

  it("Token-2022 is refused when the deployment lacks the feature", () => {
    const f = mintFixture("token2022-metadata");
    const r = checkMintRules(f.address, account(f), { ...opts, token2022Enabled: false });
    expect(r).toMatchObject({ ok: false, code: "UnsupportedTokenProgram" });
  });

  it("USDC, missing accounts and foreign owners are refused", () => {
    const f = mintFixture("classic-revoked");
    expect(checkMintRules(fixtures.usdcMint, account(f), opts)).toMatchObject({ code: "MintIsUsdc" });
    expect(checkMintRules(f.address, null, opts)).toMatchObject({ code: "MintNotFound" });
    expect(checkMintRules(f.address, { ...account(f), owner: "11111111111111111111111111111111" }, opts)).toMatchObject({
      code: "UnsupportedTokenProgram",
    });
    const garbage = { ...account(f), data: new Uint8Array(10) };
    expect(checkMintRules(f.address, garbage, opts)).toMatchObject({ code: "InvalidMint" });
  });

  it("checks authorities before extensions, like the program", () => {
    // A transfer-fee mint that still has a mint authority reports the authority.
    const f = mintFixture("token2022-transfer-fee");
    const data = base64ToBytes(f.dataBase64).slice();
    data.set([1, 0, 0, 0], 0);
    data.set(new Uint8Array(32).fill(9), 4);
    expect(checkMintRules(f.address, { ...account(f), data }, opts)).toMatchObject({ code: "MintAuthorityActive" });
  });
});

describe("decodeDeal and decodeConfig match the program", () => {
  it.each(fixtures.deals.map((d) => [d.name, d] as const))("%s", (_name, f) => {
    const d = decodeDeal(base64ToBytes(f.dataBase64));
    const e = f.expected;
    expect(d.version).toBe(e.version);
    expect(d.seller).toBe(e.seller);
    expect(d.dealId.toString()).toBe(e.dealId);
    expect(d.allowedBuyer).toBe(e.allowedBuyer);
    expect(d.tokenMint).toBe(e.tokenMint);
    expect(d.tokenProgram).toBe(e.tokenProgram);
    expect(d.tokenDecimals).toBe(e.tokenDecimals);
    expect(d.tokenAmount.toString()).toBe(e.tokenAmount);
    expect(d.minProceedsUsdc.toString()).toBe(e.minProceedsUsdc);
    expect(d.discountBps).toBe(e.discountBps);
    expect(d.createdAt.toString()).toBe(e.createdAt);
    expect(d.expiresAt.toString()).toBe(e.expiresAt);
    expect(d.status).toBe(e.status);
    expect(d.buyer).toBe(e.buyer);
    expect(d.paymentUsdc.toString()).toBe(e.paymentUsdc);
    expect(d.priceUsdE18.toString()).toBe(e.priceUsdE18);
    expect(Buffer.from(d.attestationDigest).toString("hex")).toBe(e.attestationDigestHex);
    expect(d.settledAt.toString()).toBe(e.settledAt);
    expect(d.bump).toBe(e.bump);
    expect(d.vaultBump).toBe(e.vaultBump);
  });

  it("both fixtures exercise Option<Pubkey> Some and None", () => {
    expect(fixtures.deals.map((d) => d.expected.allowedBuyer === null).sort()).toEqual([false, true]);
  });

  it("config", () => {
    const c = decodeConfig(base64ToBytes(fixtures.config.dataBase64));
    const e = fixtures.config.expected;
    expect(c).toEqual({
      admin: e.admin,
      attester: e.attester,
      usdcMint: e.usdcMint,
      paused: e.paused,
      bump: e.bump,
      pendingAttester: e.pendingAttester,
      attesterActivatesAt: BigInt(e.attesterActivatesAt),
      pendingAdmin: e.pendingAdmin,
    });
    expect(c.pendingAttester).not.toBeNull();
    expect(c.pendingAdmin).not.toBeNull();
  });

  it("config created before migrate_config decodes with nothing pending", () => {
    const full = base64ToBytes(fixtures.config.dataBase64);
    expect(full.length).toBe(CONFIG_LEN);
    const c = decodeConfig(full.subarray(0, CONFIG_V1_LEN));
    expect(c).toMatchObject({ admin: fixtures.config.expected.admin, attester: fixtures.config.expected.attester });
    expect(c.pendingAttester).toBeNull();
    expect(c.attesterActivatesAt).toBe(0n);
    expect(c.pendingAdmin).toBeNull();
    expect(activeAttester(c, 10n ** 12n)).toBe(c.attester);
  });

  it("activeAttester switches at the activation time, like Config::active_attester", () => {
    const c = decodeConfig(base64ToBytes(fixtures.config.dataBase64));
    const at = c.attesterActivatesAt;
    expect(activeAttester(c, at - 1n)).toBe(c.attester);
    expect(activeAttester(c, at)).toBe(c.pendingAttester);
    expect(activeAttester(c, Number(at) + 1)).toBe(c.pendingAttester);
    expect(activeAttester({ ...c, pendingAttester: null }, at + 1n)).toBe(c.attester);
  });

  it("rejects the wrong account type and truncated data", () => {
    const deal = base64ToBytes(fixtures.deals[0]!.dataBase64);
    expect(() => decodeConfig(deal)).toThrow(/not a Config/);
    expect(() => decodeDeal(base64ToBytes(fixtures.config.dataBase64))).toThrow(/not a Deal/);
    expect(() => decodeDeal(deal.subarray(0, 60))).toThrow(/truncated/);
    expect(Buffer.from(accountDiscriminator("Deal")).toString("hex")).toBe(Buffer.from(deal.subarray(0, 8)).toString("hex"));
  });
});

describe("decodeBid matches the program", () => {
  it.each(fixtures.bids.map((b) => [b.name, b] as const))("%s", (_name, f) => {
    const b = decodeBid(base64ToBytes(f.dataBase64));
    const e = f.expected;
    expect(b.version).toBe(e.version);
    expect(b.buyer).toBe(e.buyer);
    expect(b.bidId.toString()).toBe(e.bidId);
    expect(b.allowedSeller).toBe(e.allowedSeller);
    expect(b.tokenMint).toBe(e.tokenMint);
    expect(b.tokenProgram).toBe(e.tokenProgram);
    expect(b.tokenDecimals).toBe(e.tokenDecimals);
    expect(b.tokenAmount.toString()).toBe(e.tokenAmount);
    expect(b.maxPaymentUsdc.toString()).toBe(e.maxPaymentUsdc);
    expect(b.discountBps).toBe(e.discountBps);
    expect(b.createdAt.toString()).toBe(e.createdAt);
    expect(b.expiresAt.toString()).toBe(e.expiresAt);
    expect(b.status).toBe(e.status);
    expect(b.seller).toBe(e.seller);
    expect(b.paymentUsdc.toString()).toBe(e.paymentUsdc);
    expect(b.priceUsdE18.toString()).toBe(e.priceUsdE18);
    expect(Buffer.from(b.attestationDigest).toString("hex")).toBe(e.attestationDigestHex);
    expect(b.settledAt.toString()).toBe(e.settledAt);
    expect(b.bump).toBe(e.bump);
    expect(b.vaultBump).toBe(e.vaultBump);
  });

  it("covers an open bid with a named seller and a filled one", () => {
    expect(fixtures.bids.map((b) => b.expected.status).sort()).toEqual(["Open", "Settled"]);
    expect(fixtures.bids.map((b) => b.expected.allowedSeller === null).sort()).toEqual([false, true]);
  });

  it("does not confuse bids and deals", () => {
    const bid = base64ToBytes(fixtures.bids[0]!.dataBase64);
    const deal = base64ToBytes(fixtures.deals[0]!.dataBase64);
    expect(bid.length).toBe(deal.length);
    expect(() => decodeDeal(bid)).toThrow(/not a Deal/);
    expect(() => decodeBid(deal)).toThrow(/not a Bid/);
    expect(() => decodeBid(bid.subarray(0, 60))).toThrow(/truncated/);
  });
});

describe("SolanaRpc", () => {
  function rpc(body: unknown, status = 200) {
    const calls: { url: string; body: string }[] = [];
    const r = new SolanaRpc("https://rpc.example/secret-key", {
      fetch: async (url, init) => {
        calls.push({ url, body: init.body });
        return { status, text: async () => JSON.stringify(body) };
      },
    });
    return { r, calls };
  }

  it("decodes getAccountInfo", async () => {
    const f = mintFixture("classic-revoked");
    const { r, calls } = rpc({
      jsonrpc: "2.0",
      id: 1,
      result: { context: { slot: 1 }, value: { owner: f.owner, lamports: 1461600, executable: false, data: [f.dataBase64, "base64"] } },
    });
    const a = await r.getAccountInfo(f.address);
    expect(a?.owner).toBe(SPL_TOKEN_PROGRAM_ID);
    expect(a?.lamports).toBe(1461600n);
    expect(parseMint(a!.owner, a!.data).decimals).toBe(6);
    expect(JSON.parse(calls[0]!.body)).toMatchObject({
      method: "getAccountInfo",
      params: [f.address, { encoding: "base64", commitment: "confirmed" }],
    });
  });

  it("returns null for a missing account", async () => {
    const { r } = rpc({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: null } });
    expect(await r.getAccountInfo("x")).toBeNull();
  });

  it("surfaces RPC errors without the URL", async () => {
    const { r } = rpc({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid param" } });
    const err = (await r.getGenesisHash().catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/RpcFailed: getGenesisHash: -32602 Invalid param/);
    expect(err.message).not.toContain("secret-key");
    const { r: r2 } = rpc({}, 503);
    await expect(r2.getGenesisHash()).rejects.toThrow(/HTTP 503/);
  });
});

describe("state.rs mirror", () => {
  const stateRs = readFileSync(fileURLToPath(new URL("../../../programs/midpoint/src/state.rs", import.meta.url)), "utf8");
  /** Field names of a Rust struct, in declaration order, camelCased. */
  function rustFields(name: string): string[] {
    const body = new RegExp(`pub struct ${name} \\{([\\s\\S]*?)\\n\\}`).exec(stateRs)?.[1];
    if (!body) throw new Error(`struct ${name} not found in state.rs`);
    return [...body.matchAll(/^\s*pub (\w+):/gm)].map((m) => m[1]!.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()));
  }

  it("decodeDeal reads the Deal fields in the program's order", () => {
    const deal = fixtures.deals[0]!;
    expect(Object.keys(decodeDeal(base64ToBytes(deal.dataBase64)))).toEqual(rustFields("Deal"));
  });

  it("decodeConfig reads the Config fields in the program's order", () => {
    expect(Object.keys(decodeConfig(base64ToBytes(fixtures.config.dataBase64)))).toEqual(rustFields("Config"));
  });
});
