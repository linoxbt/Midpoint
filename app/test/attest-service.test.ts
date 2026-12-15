import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { ed25519 } from "@noble/curves/ed25519.js";
import { beforeEach, describe, expect, it } from "vitest";

import { type AttestationSigner, keypairSigner } from "@midpoint/core/attest";
import { base58Decode, base58Encode } from "@midpoint/core/base58";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import type { EvaluateDeps } from "@midpoint/core/evaluate";
import { fixtureCoinGecko, FIXTURE_MARKET, FIXTURE_RECORDING } from "@midpoint/core/fixture-market";
import { HttpError } from "@midpoint/core/http";
import { ATTESTATION } from "@midpoint/core/config";
import { decodeMessage, messageDigest } from "@midpoint/core/message";
import { checkSourceHashes, recomputeFromSources } from "@midpoint/core/settlement";
import { bidPda, configPda, dealPda } from "@midpoint/core/pda";
import { mintChecker } from "@midpoint/core/evaluate";
import { decodeDeal, parseMint } from "@midpoint/core/solana";

import { type KvStore, memoryKv, memoryRateLimiter } from "@/server/limits";
import { type AttestationLog, type AttestationRecord, memoryLog, sqlLog } from "@/server/log";
import { setLogSink } from "@/server/observe";
import { type AttestDeps, attest, LOCK_TTL_MS } from "@/server/services/attest";

import { bodyOf } from "./support/json";
import {
  encodeBid,
  encodeConfig,
  encodeDeal,
  FakeChain,
  FIXTURES,
  fixtureBid,
  fixtureDeal,
  fixtureMint,
  PROGRAM_ID,
} from "./support/chain";

const DEVNET = CLUSTER_INFO.devnet;
const OPEN = fixtureDeal("open-named-buyer");
const OPEN_ADDRESS = FIXTURES.deals[0]!.address;
const NOW = 1_797_000_000; // between the fixture deal's created_at and expires_at
const IP = "203.0.113.7";

function signerFromSeed(byte: number): AttestationSigner {
  const seed = new Uint8Array(32).fill(byte);
  const secret = new Uint8Array(64);
  secret.set(seed);
  secret.set(ed25519.getPublicKey(seed), 32);
  return keypairSigner(secret);
}

interface Harness {
  deps: AttestDeps;
  chain: FakeChain;
  log: ReturnType<typeof memoryLog>;
  clock: { now: number };
  signs: { count: number };
}

function harness(over: Partial<AttestDeps> = {}): Harness {
  const chain = new FakeChain();
  const signer = signerFromSeed(9);
  const signs = { count: 0 };
  const countingSigner: AttestationSigner = {
    publicKey: signer.publicKey,
    sign: (m) => {
      signs.count++;
      return signer.sign(m);
    },
  };
  chain.set(
    configPda(PROGRAM_ID)[0],
    PROGRAM_ID,
    encodeConfig({
      admin: base58Encode(new Uint8Array(32).fill(3)),
      attester: signer.publicKey,
      usdcMint: DEVNET.usdcMint,
      paused: false,
      bump: configPda(PROGRAM_ID)[1],
    }),
  );
  chain.set(OPEN_ADDRESS, PROGRAM_ID, encodeDeal(OPEN));
  const revoked = fixtureMint("classic-revoked");
  chain.accounts.set(OPEN.tokenMint, revoked.account);

  const clock = { now: NOW };
  chain.clockSecs = () => clock.now;
  const log = memoryLog();
  const evaluator: EvaluateDeps = {
    coingecko: fixtureCoinGecko(),
    checkMint: mintChecker(chain, { usdcMint: DEVNET.usdcMint, token2022Enabled: false }),
  };
  const deps: AttestDeps = {
    cluster: "devnet",
    programId: PROGRAM_ID,
    mode: "fixture",
    rpc: chain,
    evaluator,
    signer: countingSigner,
    log,
    ipLimiter: memoryRateLimiter(6, 60_000, () => clock.now * 1000),
    kv: memoryKv(() => clock.now * 1000),
    nowSecs: () => clock.now,
    logError: () => {},
    ...over,
  };
  return { deps, chain, log, clock, signs };
}

/** Adds an open deal for `mint` (seller of the fixture, a new deal id) and returns its address. */
function addDeal(h: Harness, mint: string, dealId: bigint, patch: Partial<typeof OPEN> = {}): string {
  const [address, bump] = dealPda(PROGRAM_ID, OPEN.seller, dealId);
  h.chain.set(address, PROGRAM_ID, encodeDeal({ ...OPEN, dealId, tokenMint: mint, bump, ...patch }));
  return address;
}

const post = (h: Harness, deal: unknown, ip = IP) => attest(h.deps, { body: { deal }, ip });

describe("test support", () => {
  it("encodes deals exactly as the program does", () => {
    for (const fixture of FIXTURES.deals) {
      expect(Buffer.from(encodeDeal(fixtureDeal(fixture.name))).toString("base64")).toBe(fixture.dataBase64);
    }
    for (const fixture of FIXTURES.bids) {
      expect(Buffer.from(encodeBid(fixtureBid(fixture.name))).toString("base64")).toBe(fixture.dataBase64);
    }
    const c = FIXTURES.config;
    expect(Buffer.from(encodeConfig(c.expected)).toString("base64")).toBe(c.dataBase64);
  });
});

describe("POST /api/attest for bids", () => {
  const BID = fixtureBid("open-named-seller");

  /** An open bid on the fixture deal's (classic, revoked) mint, at its real PDA. */
  function addBid(h: Harness, bidId: bigint, patch: Partial<typeof BID> = {}): string {
    const [address, bump] = bidPda(PROGRAM_ID, BID.buyer, bidId);
    h.chain.set(
      address,
      PROGRAM_ID,
      encodeBid({ ...BID, bidId, bump, tokenMint: OPEN.tokenMint, tokenProgram: OPEN.tokenProgram, tokenDecimals: 6, ...patch }),
    );
    return address;
  }

  it("signs an open bid with the bid address and its created_at in the message", async () => {
    const h = harness();
    const address = addBid(h, 11n);
    const res = await attest(h.deps, { body: { bid: address }, ip: IP });
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    const message = Buffer.from(body.messageB64, "base64");
    expect(ed25519.verify(Buffer.from(body.signatureB64, "base64"), message, base58Decode(body.attesterPubkey))).toBe(true);
    const m = decodeMessage(message);
    expect(m.deal).toBe(address);
    expect(m.tokenMint).toBe(OPEN.tokenMint);
    expect(m.createdAt).toBe(BID.createdAt);
    expect(h.log.entries).toHaveLength(1);
    expect((h.log.entries[0] as AttestationRecord).deal).toBe(address);

    // The body key does not decide the kind: the chain does.
    const h2 = harness();
    addBid(h2, 11n);
    expect((await post(h2, address)).status).toBe(200);
  });

  it("answers 409 for a filled or expired bid, and 404 off its seeds", async () => {
    const h = harness();
    const filled = FIXTURES.bids.find((b) => b.name === "filled")!;
    h.chain.set(filled.address, PROGRAM_ID, Buffer.from(filled.dataBase64, "base64"));
    const res = await attest(h.deps, { body: { bid: filled.address }, ip: IP });
    expect(res.status).toBe(409);
    expect(bodyOf(res).error.code).toBe("DealNotOpen");
    expect(bodyOf(res).error.message).toBe("bid is settled");

    const expired = addBid(h, 12n, { expiresAt: BigInt(NOW) });
    const late = await attest(h.deps, { body: { bid: expired }, ip: IP });
    expect(late.status).toBe(409);
    expect(bodyOf(late).error.code).toBe("DealExpired");

    const misplaced = base58Encode(new Uint8Array(32).fill(81));
    h.chain.set(misplaced, PROGRAM_ID, encodeBid({ ...BID, tokenMint: OPEN.tokenMint }));
    expect((await attest(h.deps, { body: { bid: misplaced }, ip: IP })).status).toBe(404);
    expect(h.signs.count).toBe(0);
  });
});

describe("POST /api/attest", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("signs an open deal with every field bound from chain, and logs it first", async () => {
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    expect(body.simulated).toBe(true);
    expect(body.notice).toMatch(/^SIMULATED: recorded mainnet BONK responses .* token address rewritten/);
    expect(body.recordingSha256).toBe(FIXTURE_RECORDING.sha256);

    const message = Buffer.from(body.messageB64, "base64");
    const signature = Buffer.from(body.signatureB64, "base64");
    expect(ed25519.verify(signature, message, base58Decode(body.attesterPubkey))).toBe(true);

    const m = decodeMessage(message);
    expect(m.genesisHash).toBe(DEVNET.genesisHash);
    expect(m.programId).toBe(PROGRAM_ID);
    expect(m.deal).toBe(OPEN_ADDRESS);
    expect(m.tokenMint).toBe(OPEN.tokenMint);
    expect(m.createdAt).toBe(OPEN.createdAt);
    expect(m.issuedAt).toBe(BigInt(NOW));
    expect(m.expiresAt).toBe(BigInt(NOW + 60));
    expect(body.expiresAt).toBe(NOW + 60);
    expect(m.priceUsdE18.toString()).toBe(body.guardReport.priceUsdE18);
    expect(body.args.priceUsdE18).toBe(m.priceUsdE18.toString());
    expect(body.args.poolsHashHex).toBe(body.guardReport.poolsHashHex);
    // The recorded BONK market, re-keyed to this mint (see guard_oracle.py).
    expect(body.guardReport.priceUsdE18).toBe("1895392655817");
    expect(body.guardReport.evaluatedAt).toBe(FIXTURE_MARKET.now);

    expect(h.log.entries).toHaveLength(1);
    const entry = h.log.entries[0] as AttestationRecord;
    expect(entry.mode).toBe("fixture");
    expect(entry.report.decision).toBe("accepted");
    expect(entry.signed!.signatureHex).toBe(signature.toString("hex"));
    expect(entry.signed!.digestHex).toBe(Buffer.from(messageDigest(message)).toString("hex"));
    expect(entry.sources.length).toBeGreaterThan(1);
  });

  it("returns the cached outcome for repeats within 15 s, then signs afresh", async () => {
    const first = await post(h, OPEN_ADDRESS);
    h.clock.now += 14;
    const repeat = await post(h, OPEN_ADDRESS);
    expect(repeat.headers?.["x-midpoint-attestation-cache"]).toBe("hit");
    expect(bodyOf(first).ageSecs).toBe(0);
    expect(bodyOf(repeat).ageSecs).toBe(14);
    expect({ ...bodyOf(repeat), ageSecs: 0 }).toEqual(first.body);
    expect(h.signs.count).toBe(1);
    expect(h.log.entries).toHaveLength(1);

    h.clock.now += 1; // 15 s after the first
    const fresh = await post(h, OPEN_ADDRESS);
    expect(fresh.headers?.["x-midpoint-attestation-cache"]).toBe("miss");
    expect(bodyOf(fresh).args.issuedAt).toBe(String(NOW + 15));
    expect(h.signs.count).toBe(2);
  });

  it("rejects with 422 and the guard report, logs it, and signs nothing", async () => {
    const authority = fixtureMint("classic-mint-authority");
    h.chain.accounts.set(authority.address, authority.account);
    const deal = addDeal(h, authority.address, 8n);
    const res = await post(h, deal);
    expect(res.status).toBe(422);
    const body = bodyOf(res);
    expect(body.rejected).toBe(true);
    expect(body.guardReport.code).toBe("MintAuthorityActive");
    expect(body.messageB64).toBeUndefined();
    expect(h.signs.count).toBe(0);
    expect(h.log.entries).toHaveLength(1);
    expect(h.log.entries[0]!.signed).toBeNull();
    // Rejections are cached too, so a retry loop cannot burn upstream calls.
    expect((await post(h, deal)).headers?.["x-midpoint-attestation-cache"]).toBe("hit");
    expect(h.log.entries).toHaveLength(1);
  });

  it("validates the body before anything else", async () => {
    for (const body of [
      null,
      [],
      "x",
      {},
      { deal: 5 },
      { deal: "not-base58!" },
      { deal: "1".repeat(50) },
      { deal: "2".repeat(1 << 20) },
      // Exactly one of deal or bid, and nothing else.
      { deal: OPEN_ADDRESS, bid: OPEN_ADDRESS },
      { deal: OPEN_ADDRESS, extra: true },
      { bid: OPEN_ADDRESS, maxPayment: "1" },
    ]) {
      const res = await attest(h.deps, { body, ip: IP });
      expect(res.status).toBe(400);
    }
    expect(h.chain.reads).toBe(0);
  });

  it("limits each IP to 6 requests per minute", async () => {
    const deals = [8n, 9n, 10n, 11n, 12n, 13n, 14n].map((id) => addDeal(h, OPEN.tokenMint, id));
    for (const d of deals.slice(0, 6)) expect((await post(h, d)).status).toBe(200);
    const limited = await post(h, deals[6]);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers?.["retry-after"])).toBeGreaterThan(0);
    expect((await post(h, deals[6], "198.51.100.1")).status).toBe(200);
    h.clock.now += 60;
    expect((await post(h, deals[6])).status).toBe(200);
  });

  it("refuses while paused, without caching the refusal", async () => {
    const [config, bump] = configPda(PROGRAM_ID);
    const signer = h.deps.signer.publicKey;
    const admin = base58Encode(new Uint8Array(32).fill(3));
    h.chain.set(config, PROGRAM_ID, encodeConfig({ admin, attester: signer, usdcMint: DEVNET.usdcMint, paused: true, bump }));
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("Paused");
    expect(h.log.entries).toHaveLength(0);

    h.chain.set(config, PROGRAM_ID, encodeConfig({ admin, attester: signer, usdcMint: DEVNET.usdcMint, paused: false, bump }));
    expect((await post(h, OPEN_ADDRESS)).status).toBe(200);
  });

  it("refuses when this server's key is not the configured attester", async () => {
    const other = harness({ signer: signerFromSeed(4) });
    const res = await post(other, OPEN_ADDRESS);
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("SignerMismatch");
  });

  it("refuses when the config is missing or names another USDC mint", async () => {
    const [config, bump] = configPda(PROGRAM_ID);
    h.chain.accounts.delete(config);
    expect(bodyOf(await post(h, OPEN_ADDRESS)).error.code).toBe("NotInitialized");

    const h2 = harness();
    h2.chain.set(
      config,
      PROGRAM_ID,
      encodeConfig({
        admin: OPEN.seller,
        attester: h2.deps.signer.publicKey,
        usdcMint: CLUSTER_INFO["mainnet-beta"].usdcMint,
        paused: false,
        bump,
      }),
    );
    expect(bodyOf(await post(h2, OPEN_ADDRESS)).error.code).toBe("ConfigMismatch");
  });

  it("answers 404 for addresses that are not Midpoint deals", async () => {
    const nothing = base58Encode(new Uint8Array(32).fill(77));
    expect((await post(h, nothing)).status).toBe(404);

    // Same bytes, wrong owner: a copy outside the program is not a deal.
    const imposter = base58Encode(new Uint8Array(32).fill(78));
    h.chain.set(imposter, "11111111111111111111111111111111", encodeDeal(OPEN));
    expect((await post(h, imposter)).status).toBe(404);

    // Owned by the program but at an address its seeds do not produce.
    const misplaced = base58Encode(new Uint8Array(32).fill(79));
    h.chain.set(misplaced, PROGRAM_ID, encodeDeal(OPEN));
    expect((await post(h, misplaced)).status).toBe(404);

    // The config account is program-owned but is not a deal.
    expect((await post(h, configPda(PROGRAM_ID)[0])).status).toBe(404);
  });

  it("answers 409 for settled and expired deals", async () => {
    const settled = FIXTURES.deals.find((d) => d.name === "settled")!;
    h.chain.set(settled.address, PROGRAM_ID, Buffer.from(settled.dataBase64, "base64"));
    const res = await post(h, settled.address);
    expect(res.status).toBe(409);
    expect(bodyOf(res).error.code).toBe("DealNotOpen");

    h.clock.now = Number(OPEN.expiresAt);
    const expired = await post(h, OPEN_ADDRESS);
    expect(expired.status).toBe(409);
    expect(bodyOf(expired).error.code).toBe("DealExpired");
    expect(h.signs.count).toBe(0);
  });

  it("returns no signature when the log cannot be written, and lets the next request retry", async () => {
    let healthy = false;
    const flaky: AttestationLog = {
      async record(entry) {
        if (!healthy) throw new (await import("@/server/log")).LogError("down");
        return memoryLog().record(entry);
      },
      findByDigest: async () => null,
      sources: async () => null,
      async ping() {},
    };
    const f = harness({ log: flaky });
    const res = await post(f, OPEN_ADDRESS);
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("LogUnavailable");
    expect(res.body).not.toHaveProperty("signatureB64");
    expect(res.body).not.toHaveProperty("messageB64");

    healthy = true;
    expect((await post(f, OPEN_ADDRESS)).status).toBe(200);
  });

  it("maps upstream failures to 502 without caching them", async () => {
    const failing = harness({
      evaluator: {
        coingecko: {
          token: async () => {
            throw new HttpError("UpstreamTimeout", "CoinGecko timed out");
          },
          candles: async () => {
            throw new Error("unreachable");
          },
        },
        checkMint: harness().deps.evaluator.checkMint,
      },
    });
    failing.chain.accounts.set(OPEN.tokenMint, fixtureMint("classic-revoked").account);
    const res = await post(failing, OPEN_ADDRESS);
    expect(res.status).toBe(502);
    expect(bodyOf(res).error.code).toBe("UpstreamUnavailable");

    failing.chain.fail = new (await import("@midpoint/core/solana")).RpcError(
      "getAccountInfo",
      "HTTP 500 at https://rpc.example/?api-key=secret",
    );
    const rpcDown = await post(failing, OPEN_ADDRESS);
    expect(rpcDown.status).toBe(502);
    expect(JSON.stringify(rpcDown.body)).not.toContain("secret");
  });

  it("lets only one request per deal evaluate at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = h.deps.evaluator;
    const slow: EvaluateDeps = {
      ...base,
      checkMint: async (mint) => {
        await gate;
        return base.checkMint(mint);
      },
    };
    const s = harness({ evaluator: slow });
    const first = post(s, OPEN_ADDRESS);
    await new Promise((r) => setTimeout(r, 0));
    const second = await post(s, OPEN_ADDRESS);
    expect(second.status).toBe(429);
    expect(bodyOf(second).error.code).toBe("AttestationInProgress");
    release();
    expect((await first).status).toBe(200);
    expect((await post(s, OPEN_ADDRESS)).headers?.["x-midpoint-attestation-cache"]).toBe("hit");
    expect(s.signs.count).toBe(1);
  });

  it("in live mode evaluates at the cluster clock and is not labelled simulated", async () => {
    // B3: a wall clock days off changes nothing; the cluster clock decides the window.
    const live = harness({ mode: "live", nowSecs: () => FIXTURE_MARKET.now + 3 * 86_400 });
    live.chain.clockSecs = () => FIXTURE_MARKET.now;
    const res = await post(live, OPEN_ADDRESS);
    // The deal expired before the recording's time; use a fresh one.
    expect(res.status).toBe(409);
    const deal = addDeal(live, OPEN.tokenMint, 20n, { expiresAt: BigInt(FIXTURE_MARKET.now + 3600) });
    const ok = await post(live, deal);
    expect(ok.status).toBe(200);
    expect(bodyOf(ok).simulated).toBe(false);
    expect(bodyOf(ok).notice).toBeUndefined();
    expect(decodeDeal(live.chain.accounts.get(deal)!.data).tokenMint).toBe(OPEN.tokenMint);
  });
});

describe("A: ageSecs says how long ago the outcome was issued", () => {
  it("is 0 when fresh and grows with the cache age, for refusals too", async () => {
    const h = harness();
    h.deps.nowMs = () => h.clock.now * 1000 + 999;
    const fresh = await post(h, OPEN_ADDRESS);
    expect(bodyOf(fresh).ageSecs).toBe(0);
    h.clock.now += 7;
    expect(bodyOf(await post(h, OPEN_ADDRESS)).ageSecs).toBe(7);

    // A refusal (422) carries it as well.
    const authority = fixtureMint("classic-mint-authority");
    h.chain.accounts.set(authority.address, authority.account);
    const refused = addDeal(h, authority.address, 77n);
    const r1 = await post(h, refused);
    expect(r1.status).toBe(422);
    expect(bodyOf(r1).ageSecs).toBe(0);
    h.clock.now += 3;
    expect(bodyOf(await post(h, refused)).ageSecs).toBe(3);
  });

  it("treats a cached entry without its issue time as a miss", async () => {
    const kv = memoryKv(() => NOW * 1000);
    await kv.set(`attest:result:${OPEN_ADDRESS}`, JSON.stringify({ status: 200, body: { stale: true } }), 15_000);
    const h = harness({ kv });
    const res = await post(h, OPEN_ADDRESS);
    expect(res.headers?.["x-midpoint-attestation-cache"]).toBe("miss");
    expect(bodyOf(res).signatureB64).toBeTruthy();
  });
});

describe("B3: the market window is judged on the cluster clock", () => {
  it("evaluates at the Clock sysvar time, whatever the wall clock says", async () => {
    for (const skew of [3 * 86_400, -600]) {
      const live = harness({ mode: "live", nowSecs: () => FIXTURE_MARKET.now + skew });
      live.chain.clockSecs = () => FIXTURE_MARKET.now;
      const deal = addDeal(live, OPEN.tokenMint, 21n, { expiresAt: BigInt(FIXTURE_MARKET.now + 3600) });
      const res = await post(live, deal);
      expect(res.status).toBe(200);
      expect(bodyOf(res).guardReport.evaluatedAt).toBe(FIXTURE_MARKET.now);
      expect(bodyOf(res).args.issuedAt).toBe(String(FIXTURE_MARKET.now));
    }
  });
});

describe("S15: issued_at and expiry come from the cluster clock", () => {
  it("signs at the Clock sysvar's time, read in the same round trip as config and deal", async () => {
    const h = harness();
    h.clock.now = NOW; // the wall clock, for the market window
    h.chain.clockSecs = () => NOW - 40; // the cluster runs 40 s behind
    const reads = h.chain.reads;
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(200);
    expect(bodyOf(res).args.issuedAt).toBe(String(NOW - 40));
    expect(decodeMessage(Buffer.from(bodyOf(res).messageB64, "base64")).issuedAt).toBe(BigInt(NOW - 40));
    // Config, deal and clock in one call; the mint read is the only other.
    expect(h.chain.reads - reads).toBe(2);
  });

  it("judges expiry by the cluster clock", async () => {
    const h = harness();
    const deal = addDeal(h, OPEN.tokenMint, 90n, { expiresAt: BigInt(NOW + 10) });
    h.chain.clockSecs = () => NOW + 10;
    const res = await post(h, deal);
    expect(res.status).toBe(409);
    expect(bodyOf(res).error.code).toBe("DealExpired");
  });

  it("refuses with 502 and signs nothing when the RPC returns no clock", async () => {
    const h = harness();
    h.chain.clockSecs = null;
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(502);
    expect(bodyOf(res).error.code).toBe("ClockUnavailable");
    expect(h.signs.count).toBe(0);
    // Not cached and not locked: a retry evaluates again.
    h.chain.clockSecs = () => NOW;
    expect((await post(h, OPEN_ADDRESS)).status).toBe(200);
  });
});

describe("B4: store failures answer 503, never a bare 500", () => {
  const down = () => {
    throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
  };
  const brokenKv = (over: Partial<KvStore>, base: KvStore = memoryKv()): KvStore => ({ ...base, ...over });

  it("rate limiter down: 503 StoreUnavailable with Retry-After, nothing read", async () => {
    const h = harness({ ipLimiter: { limit: async () => down() } });
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("StoreUnavailable");
    expect(Number(res.headers?.["retry-after"])).toBeGreaterThan(0);
    expect(JSON.stringify(res.body)).not.toContain("10.0.0.5");
    expect(h.chain.reads).toBe(0);
  });

  it("cache read or lock down: 503 before any evaluation", async () => {
    for (const kv of [brokenKv({ get: async () => down() }), brokenKv({ setIfAbsent: async () => down() })]) {
      const h = harness({ kv });
      const res = await post(h, OPEN_ADDRESS);
      expect(res.status).toBe(503);
      expect(bodyOf(res).error.code).toBe("StoreUnavailable");
      expect(h.signs.count).toBe(0);
    }
  });

  it("returns the logged signature even when caching it fails, and logs the failure", async () => {
    const errors: unknown[] = [];
    const h = harness({ kv: brokenKv({ set: async () => down() }), logError: (e) => errors.push(e) });
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(200);
    expect(bodyOf(res).signatureB64).toBeTruthy();
    expect(h.log.entries).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toMatch(/could not cache/);
    // The lock was released, so the next request is not stuck behind it.
    const again = await post(h, OPEN_ADDRESS);
    expect(again.status).toBe(200);
  });

  it("treats a corrupt cached entry as a miss", async () => {
    const kv = memoryKv(() => NOW * 1000);
    await kv.set(`attest:result:${OPEN_ADDRESS}`, "{not json", 15_000);
    const h = harness({ kv });
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(200);
    expect(res.headers?.["x-midpoint-attestation-cache"]).toBe("miss");
  });

  it("log down: 503 LogUnavailable with Retry-After and no signature", async () => {
    const h = harness({
      log: {
        ...memoryLog(),
        record: async () => {
          throw new (await import("@/server/log")).LogError("could not write the attestation log");
        },
      },
    });
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("LogUnavailable");
    expect(res.headers?.["retry-after"]).toBeDefined();
    expect(JSON.stringify(res.body)).not.toMatch(/signatureB64|messageB64/);
  });

  it("an undecodable config is a 503, not a 500", async () => {
    const h = harness();
    h.chain.set(configPda(PROGRAM_ID)[0], PROGRAM_ID, new Uint8Array(98));
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(503);
    expect(bodyOf(res).error.code).toBe("ConfigInvalid");
  });
});

describe("B11: the per-deal lock outlives the slowest evaluation", () => {
  it("is at least as long as every upstream timeout in sequence", () => {
    // RPC round trip + mint read (10 s each), token + candles (10 s each, plus a retry), log write.
    expect(LOCK_TTL_MS).toBeGreaterThanOrEqual(2 * 10_000 + 2 * 2 * 10_000 + 5_000);
  });

  it("a second request 30 s into a slow evaluation still waits instead of signing again", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = harness().deps.evaluator;
    const s = harness({
      evaluator: {
        ...base,
        checkMint: async (mint) => {
          await gate;
          return base.checkMint(mint);
        },
      },
    });
    const first = post(s, OPEN_ADDRESS);
    await new Promise((r) => setTimeout(r, 0));
    s.clock.now += 30;
    const second = await post(s, OPEN_ADDRESS);
    expect(second.status).toBe(429);
    expect(bodyOf(second).error.code).toBe("AttestationInProgress");
    release();
    expect((await first).status).toBe(200);
    expect(s.signs.count).toBe(1);
  });
});

describe("B14: the per-deal lock is released only by its holder", () => {
  it("A's lock expires, B takes it, A fails and releases: C still waits for B", async () => {
    const gates: { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void }[] = [];
    const base = harness().deps.evaluator;
    let n = 0;
    const tokens = ["token-a", "token-b", "token-c"];
    const s = harness({
      lockToken: () => tokens[n++]!,
      evaluator: {
        ...base,
        checkMint: async (mint) => {
          let resolve!: () => void;
          let reject!: (e: unknown) => void;
          const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
          gates.push({ promise, resolve, reject });
          await promise;
          return base.checkMint(mint);
        },
      },
    });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const a = post(s, OPEN_ADDRESS);
    await tick();
    expect(gates).toHaveLength(1);
    // A outlives its lock.
    s.clock.now += LOCK_TTL_MS / 1000 + 1;
    const b = post(s, OPEN_ADDRESS);
    await tick();
    expect(gates).toHaveLength(2);
    // A fails: nothing is cached, and its release must not free B's lock.
    gates[0]!.reject(new HttpError("UpstreamUnavailable", "down"));
    expect((await a).status).toBe(502);
    expect(await s.deps.kv.get(`attest:lock:${OPEN_ADDRESS}`)).toBe("token-b");
    const c = await post(s, OPEN_ADDRESS);
    expect(c.status).toBe(429);
    expect(bodyOf(c).error.code).toBe("AttestationInProgress");
    expect(gates).toHaveLength(2);
    gates[1]!.resolve();
    expect((await b).status).toBe(200);
    expect(await s.deps.kv.get(`attest:lock:${OPEN_ADDRESS}`)).toBeNull();
    expect(s.signs.count).toBe(1);
  });

  it("compare-and-delete in memory: only the matching value is removed", async () => {
    const kv = memoryKv();
    await kv.set("k", "mine", 10_000);
    expect(await kv.delIfEquals("k", "theirs")).toBe(false);
    expect(await kv.get("k")).toBe("mine");
    expect(await kv.delIfEquals("k", "mine")).toBe(true);
    expect(await kv.get("k")).toBeNull();
  });
});

describe("M5: one structured log line per guard decision", () => {
  it("logs accepted and rejected decisions as JSON without secrets or bodies", async () => {
    const lines: string[] = [];
    setLogSink((_level, line) => lines.push(line));
    try {
      const h = harness();
      await post(h, OPEN_ADDRESS);
      const decision = lines.map((l) => JSON.parse(l)).find((l) => l.event === "guard_decision");
      expect(decision).toMatchObject({ level: "info", kind: "deal", address: OPEN_ADDRESS, mint: OPEN.tokenMint, decision: "accepted" });
      expect(decision.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(decision.failedGuards).toEqual([]);
      expect(typeof decision.latencyMs).toBe("number");
      expect(lines.join("\n")).not.toMatch(/ohlcv_list|top_pools|signatureB64/);
    } finally {
      setLogSink();
    }
  });

  it("logs an evaluation aborted by a malformed upstream body with the body's hash", async () => {
    const lines: string[] = [];
    setLogSink((_level, line) => lines.push(line));
    try {
      const { CoinGeckoResponseError } = await import("@midpoint/core/coingecko");
      const err = Object.assign(new CoinGeckoResponseError("token response", "expected an object"), { bodySha256: "ab".repeat(32) });
      const base = harness().deps.evaluator;
      const h = harness({
        evaluator: {
          ...base,
          coingecko: {
            ...base.coingecko,
            token: async () => {
              throw err;
            },
          },
        },
      });
      const res = await post(h, OPEN_ADDRESS);
      expect(res.status).toBe(502);
      const aborted = lines.map((l) => JSON.parse(l)).find((l) => l.event === "guard_decision");
      expect(aborted).toMatchObject({ decision: "aborted", errorCode: "InvalidResponse", bodySha256: "ab".repeat(32) });
    } finally {
      setLogSink();
    }
  });
});

describe("S9: a per-mint budget for refusal bodies", () => {
  it("keeps the rows of a refusal flood but stores bodies only within the budget", async () => {
    const h = harness({ refusalLimiter: memoryRateLimiter(1, 60_000) });
    const authority = fixtureMint("classic-mint-authority");
    h.chain.accounts.set(authority.address, authority.account);
    for (const seed of [2001n, 2002n, 2003n]) {
      expect((await post(h, addDeal(h, authority.address, seed))).status).toBe(422);
    }
    expect(h.log.entries.map((e) => Boolean(e.omitBodies))).toEqual([false, true, true]);
    expect(h.log.entries).toHaveLength(3);
  });

  it("a budget store failure costs only the bodies, never the answer", async () => {
    const h = harness({
      refusalLimiter: {
        limit: async () => {
          throw new Error("down");
        },
      },
      logError: () => {},
    });
    const authority = fixtureMint("classic-mint-authority");
    h.chain.accounts.set(authority.address, authority.account);
    expect((await post(h, addDeal(h, authority.address, 2004n))).status).toBe(422);
    expect(h.log.entries[0]!.omitBodies).toBe(true);
  });
});

describe("method 2: a logged attestation verifies with core's verifier", () => {
  const migration = (name: string) => readFileSync(new URL(`../db/migrations/${name}`, import.meta.url), "utf8");

  async function verifyLogged(log: AttestationLog) {
    const h = harness({ log });
    const res = await post(h, OPEN_ADDRESS);
    expect(res.status).toBe(200);
    const body = bodyOf(res);
    const message = Buffer.from(body.messageB64, "base64");
    const m = decodeMessage(message);
    expect(m.method).toBe(ATTESTATION.METHOD_CANDLE_VWAP_BOUND);

    // What the verification page reads back: the record, then the raw bodies in log order.
    const digest = Buffer.from(messageDigest(message)).toString("hex");
    const logged = await log.findByDigest(digest);
    const sources = await log.sources(digest);
    expect(logged).not.toBeNull();
    expect(sources).not.toBeNull();
    expect(logged!.messageHex).toBe(message.toString("hex"));
    // Token first, then one candle response per candidate pool, with the fetch times core bound.
    expect(sources!.map((x) => x.kind)).toEqual(["token", ...Array(sources!.length - 1).fill("candles")]);
    expect(logged!.sourceHashes.map((x) => x.fetchedAtMs)).toEqual(sources!.map((x) => x.fetchedAtMs));

    const raw = sources!.map((x) => ({ kind: x.kind, pool: x.pool, url: x.url, sha256: x.sha256, fetchedAtMs: x.fetchedAtMs, body: x.text }));
    expect(checkSourceHashes(logged!, raw)).toEqual({ matched: raw.length, total: raw.length, mismatched: [] });
    const mintAccount = h.chain.accounts.get(OPEN.tokenMint)!;
    const decimals = parseMint(mintAccount.owner, mintAccount.data).decimals;
    const re = recomputeFromSources({ sources: raw, logged: logged!, message: m, tokenDecimals: decimals });
    expect(re.status, re.detail).toBe("pass");

    // Reordering the logged responses breaks the binding.
    if (raw.length > 2) {
      const swapped = [raw[0]!, ...raw.slice(1).reverse()];
      const swappedHashes = [logged!.sourceHashes[0]!, ...logged!.sourceHashes.slice(1).reverse()];
      const bad = recomputeFromSources({ sources: swapped, logged: { ...logged!, sourceHashes: swappedHashes }, message: m, tokenDecimals: decimals });
      expect(bad.status).toBe("fail");
    }
  }

  it("with the in-memory log", async () => {
    await verifyLogged(memoryLog());
  });

  it("with the Postgres log (PGlite), read back in ordinal order", async () => {
    const db = new PGlite();
    try {
      await db.exec([migration("0001_attestations.sql"), migration("0003_source_bodies.sql"), migration("0004_drop_unused_indexes.sql")].join("\n"));
      await verifyLogged(sqlLog(async (text, params) => (await db.query<Record<string, unknown>>(text, [...params])).rows));
    } finally {
      await db.close();
    }
  });
});
