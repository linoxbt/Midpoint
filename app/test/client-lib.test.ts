import { describe, expect, it } from "vitest";

import { signedAttestation, TEST_ATTESTER } from "./support/signed";

import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { ED25519_PROGRAM_ID } from "@midpoint/core/instructions";
import { paymentUsdc } from "@midpoint/core/math";
import { encodeMessage, type AttestationMessage } from "@midpoint/core/message";
import { bidPda, dealPda } from "@midpoint/core/pda";
import { type BidAccount, type DealAccount, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { AmountError, formatBps, formatPrice, formatUnits, formatUsdc, parseUnits } from "@/lib/amounts";
import {
  defaultFillMinimum,
  defaultMaxPayment,
  expectedPayment,
  randomDealId,
  suggestedBidMaximum,
  suggestedMinProceeds,
} from "@/lib/deal-math";
import { type BidRow, bidToOrder, type DealRow, dealToOrder, sortOrders } from "@/lib/deals";
import { planFill } from "@/lib/fill";
import { describeFailure, findProgramError } from "@/lib/program-errors";
import { ConfigError, explorerUrl, parsePublicConfig } from "@/lib/public-config";
import { savingsFromQuote } from "@/lib/savings";
import { attestationClock, fromBase64, planTake, TakeCheckError, usableUntil } from "@/lib/take";
import { expiryFromNow, field, parseDiscount, parseHours, parseWallet } from "@/lib/terms";

describe("amounts", () => {
  it("parses typed amounts exactly", () => {
    expect(parseUnits("1,250.5", 6)).toBe(1_250_500_000n);
    expect(parseUnits(".5", 2)).toBe(50n);
    expect(parseUnits("25000000", 0)).toBe(25_000_000n);
    expect(parseUnits(" 0.000001 ", 6)).toBe(1n);
  });

  it("refuses what the program could not hold", () => {
    expect(() => parseUnits("1.0000001", 6)).toThrow("at most 6 decimal places");
    expect(() => parseUnits("0", 6)).toThrow("greater than zero");
    expect(() => parseUnits("-1", 6)).toThrow(AmountError);
    expect(() => parseUnits("1e5", 6)).toThrow(AmountError);
    expect(() => parseUnits("18446744073709551616", 0)).toThrow("too large");
    expect(parseUnits("18446744073709551615", 0)).toBe(2n ** 64n - 1n);
  });

  it("reads a comma only as a thousands separator, never as a decimal point", () => {
    expect(parseUnits("1,250.5", 6)).toBe(1_250_500_000n);
    expect(parseUnits("38,000", 6)).toBe(38_000_000_000n);
    expect(parseUnits("1,234,567.25", 2)).toBe(123_456_725n);
    // Read as 38.00 and 15 before: a decimal comma moved the amount by orders of magnitude.
    expect(() => parseUnits("38.000,00", 6)).toThrow("use . for decimals");
    expect(() => parseUnits("1,5", 6)).toThrow("use . for decimals");
    expect(() => parseUnits("12,34", 6)).toThrow("use . for decimals");
    expect(() => parseUnits("1,2345", 6)).toThrow("use . for decimals");
    expect(() => parseUnits(",500", 6)).toThrow("use . for decimals");
    expect(() => parseUnits("1000,000", 6)).toThrow("use . for decimals");
    expect(() => parseDiscount("2,5")).toThrow("use . for decimals");
  });

  it("formats without floating point", () => {
    expect(formatUnits(1_250_500_000n, 6)).toBe("1,250.5");
    expect(formatUnits(1_999_999n, 6, 2)).toBe("1.99");
    expect(formatUnits(2n ** 64n - 1n, 0)).toBe("18,446,744,073,709,551,615");
    expect(formatUsdc(40_061_000_000n)).toBe("$40,061.00");
    expect(formatUsdc(460_034n)).toBe("$0.460034");
    expect(formatUsdc(-1_500_000n)).toBe("−$1.50");
    expect(formatPrice("0.000001897047900778")).toBe("$0.000001897");
    expect(formatPrice("1234.56789")).toBe("$1,234.5678");
    expect(formatPrice("0")).toBe("$0");
    expect(formatPrice(null)).toBe("—");
    expect(formatBps(300)).toBe("3%");
    expect(formatBps(250)).toBe("2.5%");
    expect(formatBps(5)).toBe("0.05%");
  });
});

describe("deal math", () => {
  const quote = {
    tokenAmount: 25_000_000n * 10n ** 6n,
    tokenDecimals: 6,
    priceUsdE18: 1_652_000_000_000_000n,
    discountBps: 300,
  };

  it("uses the program's formula", () => {
    expect(expectedPayment(quote)).toBe(paymentUsdc(quote));
    expect(expectedPayment(quote)).toBe(40_061_000_000n);
  });

  it("returns null where take would fail", () => {
    expect(expectedPayment({ ...quote, tokenAmount: 1n })).toBeNull();
  });

  it("suggests a 2% floor for the seller and a 1% ceiling for the buyer", () => {
    expect(suggestedMinProceeds(100_000_000n)).toBe(98_000_000n);
    expect(suggestedMinProceeds(101n)).toBe(98n); // 98.98 rounds down
    expect(defaultMaxPayment(100_000_000n)).toBe(101_000_000n);
    expect(defaultMaxPayment(101n)).toBe(103n); // 102.01 rounds up
  });

  it("draws non-zero u64 deal ids", () => {
    const ids = new Set(Array.from({ length: 50 }, randomDealId));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id > 0n && id < 2n ** 64n).toBe(true);
  });
});

describe("program errors", () => {
  it("names Midpoint errors from hex codes and Anchor logs", () => {
    expect(findProgramError("Transaction simulation failed: custom program error: 0x178c")?.name).toBe("MaxPaymentExceeded");
    expect(
      findProgramError(null, ["Program log: AnchorError occurred. Error Code: DealExpired. Error Number: 6004. Error Message: x"])?.name,
    ).toBe("DealExpired");
    expect(findProgramError("custom program error: 0x1")).toBeNull();
  });

  it("describes failures in a sentence", () => {
    expect(describeFailure(new Error("custom program error: 0x178b"))).toMatch(/\(MinProceedsNotMet\)\.$/);
    expect(describeFailure(new Error("User rejected the request."))).toBe("You declined the transaction in your wallet.");
    expect(describeFailure(new Error("x".repeat(300)))).toHaveLength(201);
  });
});

describe("public config", () => {
  const raw = {
    cluster: "devnet",
    rpcUrl: "https://api.devnet.solana.com",
    programId: "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC",
    appUrl: "https://midpoint.example/",
  };

  it("parses and links to the right explorer cluster", () => {
    const cfg = parsePublicConfig(raw);
    expect(cfg.appUrl).toBe("https://midpoint.example");
    expect(cfg.info.usdcMint).toBe(CLUSTER_INFO.devnet.usdcMint);
    expect(explorerUrl(cfg, "tx", "abc")).toBe("https://explorer.solana.com/tx/abc?cluster=devnet");
    expect(explorerUrl(parsePublicConfig({ ...raw, cluster: "mainnet-beta" }), "address", "abc")).toBe(
      "https://explorer.solana.com/address/abc",
    );
  });

  it("refuses incomplete or wrong values", () => {
    expect(() => parsePublicConfig({ ...raw, rpcUrl: undefined })).toThrow(ConfigError);
    expect(() => parsePublicConfig({ ...raw, cluster: "localnet" })).toThrow("unknown cluster");
    expect(() => parsePublicConfig({ ...raw, programId: "not-a-key" })).toThrow("base58");
  });
});

describe("savings", () => {
  const sell = {
    ok: true as const,
    inAmount: "0",
    outAmount: "38000000000",
    priceImpact: "0.2",
    venues: [],
  };
  const buy = {
    ok: true as const,
    inAmount: "0",
    outAmount: "20000000",
    priceImpact: "0.2",
    venues: [],
  };

  it("compares each side with the deal", () => {
    const s = savingsFromQuote({ asOf: "", label: "", sell, buy }, 25_000_000n, 40_000_000_000n);
    expect(s.seller).toBe(2_000_000_000n); // the deal pays $2,000 more than a market sell
    expect(s.buyer).toBe(8_000_000_000n); // 5,000,000 fewer tokens, worth $8,000 at the deal price
  });

  it("leaves a side empty when its quote failed or there is no payment", () => {
    expect(savingsFromQuote({ asOf: "", label: "", sell: { ok: false, error: "x" }, buy: null }, 1n, 1n)).toEqual({
      seller: null,
      buyer: null,
    });
    expect(savingsFromQuote({ asOf: "", label: "", sell, buy }, 1n, null)).toEqual({ seller: null, buyer: null });
  });
});

describe("planTake", () => {
  const programId = "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC";
  const seller = "GPCFfBVrVFYruboQaRJb59DbVZZUNikddr5xAgkXLQPr";
  const buyer = "BuVx1NcZQpMZs6yWYJY99d7wF3eZGZZC1WN8vwqmTvwj";
  const bonk = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const [dealAddress] = dealPda(programId, seller, 7n);
  const cluster = CLUSTER_INFO.devnet;
  const deal: DealAccount = {
    version: 1,
    seller,
    dealId: 7n,
    allowedBuyer: null,
    tokenMint: bonk,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    tokenDecimals: 5,
    tokenAmount: 1_000_000_000n * 10n ** 5n,
    minProceedsUsdc: 1_000_000n,
    discountBps: 300,
    createdAt: 1_797_000_000n,
    expiresAt: 1_797_086_400n,
    status: "Open",
    buyer: "11111111111111111111111111111111",
    paymentUsdc: 0n,
    priceUsdE18: 0n,
    attestationDigest: new Uint8Array(32),
    settledAt: 0n,
    bump: 255,
    vaultBump: 254,
  };
  const message: AttestationMessage = {
    genesisHash: cluster.genesisHash,
    programId,
    deal: dealAddress,
    tokenMint: bonk,
    createdAt: deal.createdAt,
    priceUsdE18: 1_897_047_900_778n,
    liquidityUsdCents: 24_027_809n,
    poolCount: 2,
    poolsHash: new Uint8Array(32).fill(7),
    method: 1,
    flags: 0,
    windowSecs: 1800,
    issuedAt: 1_797_000_180n,
    expiresAt: 1_797_000_240n,
  };
  const attestation = (m: AttestationMessage = message) => signedAttestation(m);
  const payment = paymentUsdc({
    tokenAmount: deal.tokenAmount,
    tokenDecimals: 5,
    priceUsdE18: message.priceUsdE18,
    discountBps: 300,
  });
  const plan = (over: Partial<Parameters<typeof planTake>[0]> = {}) =>
    planTake({
      attestation: attestation(),
      attester: TEST_ATTESTER,
      deal,
      dealAddress,
      buyer,
      programId,
      cluster,
      maxPaymentUsdc: payment,
      nowSecs: 1_797_000_200,
      ...over,
    });

  it("builds the take transaction from the signed message", () => {
    const p = plan();
    expect(p.payment).toBe(payment);
    expect(p.instructions).toHaveLength(5);
    const verify = p.instructions[3]!;
    expect(verify.programId).toBe(ED25519_PROGRAM_ID);
    // The verify instruction carries the exact signed bytes.
    expect(Buffer.from(verify.data).includes(Buffer.from(encodeMessage(message)))).toBe(true);
    expect(p.instructions[4]!.programId).toBe(programId);
  });

  it("refuses a signature for anything but this deal", () => {
    const cases: [Partial<AttestationMessage>, string][] = [
      [{ genesisHash: CLUSTER_INFO["mainnet-beta"].genesisHash }, "WrongCluster"],
      [{ programId: bonk }, "WrongProgram"],
      [{ deal: dealPda(programId, seller, 8n)[0] }, "WrongDeal"],
      [{ tokenMint: seller }, "WrongToken"],
      [{ createdAt: deal.createdAt + 1n }, "WrongCreatedAt"],
    ];
    for (const [change, code] of cases) {
      expect(() => plan({ attestation: attestation({ ...message, ...change }) }), code).toThrow(
        expect.objectContaining({ code }) as unknown as Error,
      );
    }
  });

  it("checks expiry and both limits before the wallet is asked", () => {
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return e instanceof TakeCheckError ? e.code : String(e);
      }
      return "no error";
    };
    expect(code(() => plan({ nowSecs: Number(message.expiresAt) }))).toBe("AttestationExpired");
    // A price signed with a longer lifetime is still refused once it is over 60 s old.
    const longLived = attestation({ ...message, expiresAt: message.issuedAt + 180n });
    expect(code(() => plan({ attestation: longLived, nowSecs: Number(message.issuedAt) + 60 }))).toBe("no error");
    expect(code(() => plan({ attestation: longLived, nowSecs: Number(message.issuedAt) + 61 }))).toBe("AttestationTooOld");
    expect(code(() => plan({ maxPaymentUsdc: payment - 1n }))).toBe("MaxPaymentExceeded");
    expect(code(() => plan({ deal: { ...deal, minProceedsUsdc: payment + 1n } }))).toBe("MinProceedsNotMet");
    expect(code(() => plan({ attestation: { ...attestation(), messageB64: "AAAA" } }))).toBe("MessageInvalid");
  });

  it("judges a price's age by the signer's clock, not the device clock", () => {
    const longLived = attestation({ ...message, expiresAt: message.issuedAt + 180n });
    const plan = (requestedAtMs: number, nowMs: number) => {
      try {
        planTake({
          attestation: longLived,
          attester: TEST_ATTESTER,
          deal,
          dealAddress,
          buyer,
          programId,
          cluster,
          maxPaymentUsdc: 10n ** 12n,
          nowSecs: attestationClock(longLived.messageB64, requestedAtMs, nowMs),
        });
      } catch (e) {
        return e instanceof TakeCheckError ? e.code : String(e);
      }
      return "no error";
    };
    // A device clock an hour fast or an hour slow: a price used 2 s after the
    // request is fresh, and one used 61 s after is too old, either way.
    for (const skewMs of [3_600_000, -3_600_000, 0]) {
      const t0 = Number(message.issuedAt) * 1000 + skewMs;
      expect(plan(t0, t0 + 2_000)).toBe("no error");
      expect(plan(t0, t0 + 61_000)).toBe("AttestationTooOld");
    }
    // A device clock that steps backwards never makes a price younger than signed.
    expect(attestationClock(longLived.messageB64, 10_000, 5_000)).toBe(Number(message.issuedAt));
    expect(() => attestationClock("AAAA", 0, 0)).toThrow(TakeCheckError);
  });

  it("checks the signature, the signer and the arguments before the wallet is asked", () => {
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return e instanceof TakeCheckError ? e.code : String(e);
      }
      return "no error";
    };
    const good = attestation();
    // A signature over other bytes.
    const forged = { ...good, signatureB64: signedAttestation({ ...message, priceUsdE18: message.priceUsdE18 * 2n }).signatureB64 };
    expect(code(() => plan({ attestation: forged }))).toBe("SignatureInvalid");
    expect(code(() => plan({ attestation: { ...good, signatureB64: "AAAA" } }))).toBe("SignatureInvalid");
    // A valid signature, by a key the program's config does not accept.
    const otherKey = signedAttestation(message, new Uint8Array(32).fill(6));
    expect(code(() => plan({ attestation: otherKey }))).toBe("WrongAttester");
    expect(code(() => plan({ attester: otherKey.attesterPubkey }))).toBe("WrongAttester");
    // Arguments or an expiry that differ from the signed message.
    expect(code(() => plan({ attestation: { ...good, args: { ...good.args, priceUsdE18: "1" } } }))).toBe("ArgsMismatch");
    expect(code(() => plan({ attestation: { ...good, args: { ...good.args, poolsHashHex: "00".repeat(32) } } }))).toBe("ArgsMismatch");
    expect(code(() => plan({ attestation: { ...good, expiresAt: good.expiresAt + 60 } }))).toBe("ArgsMismatch");
    expect(code(() => plan())).toBe("no error");
  });

  it("counts the server's cache age when judging a price's age", () => {
    const longLived = attestation({ ...message, expiresAt: message.issuedAt + 180n });
    const t0 = 5_000_000;
    // A price the server signed 15 s before handing it out: 50 s later locally it is 65 s old.
    const now = attestationClock(longLived.messageB64, t0, t0 + 50_000, 15);
    expect(now).toBe(Number(message.issuedAt) + 65);
    expect(() =>
      planTake({ attestation: longLived, attester: TEST_ATTESTER, deal, dealAddress, buyer, programId, cluster, maxPaymentUsdc: 10n ** 12n, nowSecs: now }),
    ).toThrow(expect.objectContaining({ code: "AttestationTooOld" }) as unknown as Error);
    // Missing or nonsense ages count as zero.
    expect(attestationClock(longLived.messageB64, t0, t0 + 50_000)).toBe(Number(message.issuedAt) + 50);
    expect(attestationClock(longLived.messageB64, t0, t0 + 50_000, Number.NaN)).toBe(Number(message.issuedAt) + 50);
    expect(attestationClock(longLived.messageB64, t0, t0 + 50_000, -9)).toBe(Number(message.issuedAt) + 50);
  });

  it("knows the last second the program would take the price", () => {
    expect(usableUntil({ issuedAt: 100n, expiresAt: 160n })).toBe(159n);
    expect(usableUntil({ issuedAt: 100n, expiresAt: 400n })).toBe(160n);
    expect(plan().usableUntil).toBe(message.expiresAt - 1n);
  });

  it("decodes base64", () => {
    expect(Array.from(fromBase64("AP8="))).toEqual([0, 255]);
  });
});

describe("planFill", () => {
  const programId = "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC";
  const buyer = "GPCFfBVrVFYruboQaRJb59DbVZZUNikddr5xAgkXLQPr";
  const seller = "BuVx1NcZQpMZs6yWYJY99d7wF3eZGZZC1WN8vwqmTvwj";
  const bonk = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const [bidAddress] = bidPda(programId, buyer, 4n);
  const cluster = CLUSTER_INFO.devnet;
  const price = 1_897_047_900_778n;
  const tokenAmount = 1_000_000_000n * 10n ** 5n;
  const payment = paymentUsdc({ tokenAmount, tokenDecimals: 5, priceUsdE18: price, discountBps: 300 });
  const bid: BidAccount = {
    version: 1,
    buyer,
    bidId: 4n,
    allowedSeller: null,
    tokenMint: bonk,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    tokenDecimals: 5,
    tokenAmount,
    maxPaymentUsdc: payment + 50_000n,
    discountBps: 300,
    createdAt: 1_797_000_000n,
    expiresAt: 1_797_086_400n,
    status: "Open",
    seller: "11111111111111111111111111111111",
    paymentUsdc: 0n,
    priceUsdE18: 0n,
    attestationDigest: new Uint8Array(32),
    settledAt: 0n,
    bump: 255,
    vaultBump: 254,
  };
  const message: AttestationMessage = {
    genesisHash: cluster.genesisHash,
    programId,
    deal: bidAddress,
    tokenMint: bonk,
    createdAt: bid.createdAt,
    priceUsdE18: price,
    liquidityUsdCents: 24_027_809n,
    poolCount: 2,
    poolsHash: new Uint8Array(32).fill(7),
    method: 1,
    flags: 0,
    windowSecs: 1800,
    issuedAt: 1_797_000_180n,
    expiresAt: 1_797_000_240n,
  };
  const attestation = (m: AttestationMessage = message) => signedAttestation(m);
  const plan = (over: Partial<Parameters<typeof planFill>[0]> = {}) =>
    planFill({
      attestation: attestation(),
      attester: TEST_ATTESTER,
      bid,
      bidAddress,
      seller,
      programId,
      cluster,
      minProceedsUsdc: payment,
      nowSecs: 1_797_000_200,
      ...over,
    });
  const code = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return e instanceof TakeCheckError ? e.code : String(e);
    }
    return "no error";
  };

  it("builds the fill transaction and reports the buyer's refund", () => {
    const p = plan();
    expect(p.payment).toBe(payment);
    expect(p.refund).toBe(50_000n);
    expect(p.instructions).toHaveLength(6);
    // The Ed25519 verify sits immediately before fill_bid, as the program requires.
    expect(p.instructions[4]!.programId).toBe(ED25519_PROGRAM_ID);
    expect(Buffer.from(p.instructions[4]!.data).includes(Buffer.from(encodeMessage(message)))).toBe(true);
    const fill = p.instructions[5]!;
    expect(fill.programId).toBe(programId);
    expect(fill.keys[0]).toEqual({ pubkey: seller, isSigner: true, isWritable: true });
    expect(fill.keys[3]!.pubkey).toBe(buyer);
  });

  it("refuses a signature for anything but this request", () => {
    expect(code(() => plan({ attestation: attestation({ ...message, deal: dealPda(programId, buyer, 4n)[0] }) }))).toBe("WrongDeal");
    expect(code(() => plan({ attestation: attestation({ ...message, tokenMint: seller }) }))).toBe("WrongToken");
    expect(code(() => plan({ attestation: attestation({ ...message, createdAt: 1n }) }))).toBe("WrongCreatedAt");
    expect(code(() => plan({ attestation: attestation({ ...message, programId: bonk }) }))).toBe("WrongProgram");
  });

  it("checks expiry, the escrowed maximum and the seller's minimum", () => {
    expect(code(() => plan({ nowSecs: Number(message.expiresAt) }))).toBe("AttestationExpired");
    const longLived = attestation({ ...message, expiresAt: message.issuedAt + 180n });
    expect(code(() => plan({ attestation: longLived, nowSecs: Number(message.issuedAt) + 60 }))).toBe("no error");
    expect(code(() => plan({ attestation: longLived, nowSecs: Number(message.issuedAt) + 61 }))).toBe("AttestationTooOld");
    expect(code(() => plan({ bid: { ...bid, maxPaymentUsdc: payment - 1n } }))).toBe("MaxPaymentExceeded");
    expect(code(() => plan({ minProceedsUsdc: payment + 1n }))).toBe("MinProceedsNotMet");
  });

  it("suggests an escrow 5% over today and a fill minimum 1% under, both on the safe side", () => {
    expect(suggestedBidMaximum(100_000_000n)).toBe(105_000_000n);
    expect(suggestedBidMaximum(1n)).toBe(2n);
    expect(defaultFillMinimum(100_000_000n)).toBe(99_000_000n);
    expect(defaultFillMinimum(1n)).toBe(0n);
  });
});

describe("dealAddressFrom", () => {
  const DEAL = "va72KTN6W2FGgRnqWbCxJfNe2swo9uEdVm6MiK7YafK";
  it("reads a bare address, a deal link, an Actions URL and a dial.to Blink", async () => {
    const { dealAddressFrom } = await import("@/lib/deal-link");
    expect(dealAddressFrom(` ${DEAL} `)).toBe(DEAL);
    expect(dealAddressFrom(`https://midpoint.example/d/${DEAL}`)).toBe(DEAL);
    expect(dealAddressFrom(`https://midpoint.example/d/${DEAL}?ref=x`)).toBe(DEAL);
    expect(dealAddressFrom(`https://midpoint.example/b/${DEAL}`)).toBe(DEAL);
    expect(dealAddressFrom(`https://midpoint.example/api/actions/deal/${DEAL}`)).toBe(DEAL);
    const dial = `https://dial.to/?${new URLSearchParams({ action: `solana-action:https://midpoint.example/api/actions/deal/${DEAL}`, cluster: "devnet" })}`;
    expect(dealAddressFrom(dial)).toBe(DEAL);
  });

  it("returns null for text with no address, or more than one unmarked address", async () => {
    const { dealAddressFrom } = await import("@/lib/deal-link");
    expect(dealAddressFrom("")).toBeNull();
    expect(dealAddressFrom("https://midpoint.example/app")).toBeNull();
    expect(dealAddressFrom("not a deal")).toBeNull();
    expect(dealAddressFrom(`${DEAL} 3GArTPr8jM7gkm3vhx6j4wrLG9PCQZGG7UDPsfN7QMEy`)).toBeNull();
  });
});

describe("order rows", () => {
  const deal: DealRow = {
    address: "D1",
    status: "Settled",
    seller: "S",
    allowedBuyer: "B",
    buyer: "B",
    tokenMint: "M",
    tokenDecimals: 6,
    tokenAmount: "1000000",
    minProceedsUsdc: "900000",
    discountBps: 300,
    createdAt: "100",
    expiresAt: "200",
    paymentUsdc: "950000",
    settledAt: "150",
    role: "seller",
  };
  const bid: BidRow = {
    address: "B1",
    status: "Open",
    buyer: "B",
    allowedSeller: null,
    seller: null,
    tokenMint: "M",
    tokenDecimals: 9,
    tokenAmount: "5",
    maxPaymentUsdc: "2000000",
    discountBps: 100,
    createdAt: "50",
    expiresAt: "500",
    paymentUsdc: null,
    settledAt: null,
    role: "buyer",
  };

  it("shows a settled deal's payment and an open bid's escrowed maximum", () => {
    const d = dealToOrder(deal);
    expect(d).toMatchObject({ kind: "deal", href: "/d/D1", maker: "S", named: "B", usdc: 950_000n, usdcLabel: "Paid", settledAt: 150 });
    const b = bidToOrder(bid);
    expect(b).toMatchObject({ kind: "bid", href: "/b/B1", maker: "B", named: null, usdc: 2_000_000n, usdcLabel: "Up to", settledAt: null });
    expect(dealToOrder({ ...deal, paymentUsdc: null, status: "Open" })).toMatchObject({ usdc: 900_000n, usdcLabel: "Minimum" });
  });

  it("lists open orders first, newest first within each group", () => {
    const rows = sortOrders([
      dealToOrder(deal),
      bidToOrder(bid),
      bidToOrder({ ...bid, address: "B2", createdAt: "60" }),
      dealToOrder({ ...deal, address: "D2", createdAt: "300" }),
    ]);
    expect(rows.map((r) => r.address)).toEqual(["B2", "B1", "D2", "D1"]);
  });
});

describe("order terms", () => {
  it("parses discounts within the program's limit", () => {
    expect(parseDiscount("3")).toBe(300);
    expect(parseDiscount("0")).toBe(0);
    expect(parseDiscount("2.5")).toBe(250);
    expect(() => parseDiscount("51")).toThrow(/at most/);
  });

  it("parses hours up to seven days", () => {
    expect(parseHours("24")).toBe(24);
    expect(() => parseHours("0")).toThrow();
    expect(() => parseHours("169")).toThrow(/7 days/);
  });

  it("accepts only Solana addresses for a named counterparty", () => {
    expect(parseWallet(" GkxCNwe4QKfeBKrnUDaUiwjPinUY8WV7uCXanUd7LtcC ")).toBe("GkxCNwe4QKfeBKrnUDaUiwjPinUY8WV7uCXanUd7LtcC");
    expect(() => parseWallet("11111111111111111111111111111111")).toThrow(/never sign/);
    expect(() => parseWallet("not-an-address")).toThrow(/Solana address/);
  });

  it("keeps a full-length order inside the 7-day limit", () => {
    const now = Math.floor(Date.now() / 1000);
    const at = Number(expiryFromNow(168));
    expect(at).toBeGreaterThan(now + 167 * 3600);
    expect(at).toBeLessThan(now + 7 * 86_400);
  });

  it("reports an empty field without an error and a bad one with it", () => {
    expect(field("", parseHours)).toEqual({ ok: false, error: null });
    expect(field("x", parseHours)).toMatchObject({ ok: false, error: "enter a number of hours" });
    expect(field("2", parseHours)).toEqual({ ok: true, value: 2 });
  });
});
