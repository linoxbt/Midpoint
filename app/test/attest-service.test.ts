import { ed25519 } from "@noble/curves/ed25519.js";
import { beforeEach, describe, expect, it } from "vitest";

import { type AttestationSigner, keypairSigner } from "@midpoint/core/attest";
import { base58Decode, base58Encode } from "@midpoint/core/base58";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import type { EvaluateDeps } from "@midpoint/core/evaluate";
import { fixtureCoinGecko, FIXTURE_MARKET } from "@midpoint/core/fixture-market";
import { HttpError } from "@midpoint/core/http";
import { decodeMessage, messageDigest } from "@midpoint/core/message";
import { bidPda, configPda, dealPda } from "@midpoint/core/pda";
import { mintChecker } from "@midpoint/core/evaluate";
import { decodeDeal } from "@midpoint/core/solana";

import { memoryKv, memoryRateLimiter } from "@/server/limits";
import { type AttestationLog, type AttestationRecord, memoryLog } from "@/server/log";
import { type AttestDeps, attest } from "@/server/services/attest";

import { bodyOf } from "./support/json";
import { encodeBid, encodeConfig, encodeDeal, FakeChain, FIXTURES, fixtureBid, fixtureDeal, fixtureMint, PROGRAM_ID } from "./support/chain";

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
    expect(body.notice).toMatch(/SIMULATED TEST DATA/);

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
    expect(m.expiresAt).toBe(BigInt(NOW + 180));
    expect(body.expiresAt).toBe(NOW + 180);
    expect(m.priceUsdE18.toString()).toBe(body.guardReport.priceUsdE18);
    expect(body.args.priceUsdE18).toBe(m.priceUsdE18.toString());
    expect(body.args.poolsHashHex).toBe(body.guardReport.poolsHashHex);
    // The recorded BONK market, re-keyed to this mint (see guard_oracle.py).
    expect(body.guardReport.priceUsdE18).toBe("1897047900778");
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
    expect(repeat.body).toEqual(first.body);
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

  it("in live mode evaluates at the wall clock and is not labelled simulated", async () => {
    const live = harness({ mode: "live", nowSecs: () => FIXTURE_MARKET.now });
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
