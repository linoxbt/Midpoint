import { describe, expect, it } from "vitest";

import { base58Encode } from "@midpoint/core/base58";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { ED25519_PROGRAM_ID } from "@midpoint/core/instructions";
import { paymentUsdc } from "@midpoint/core/math";
import { encodeMessage, type AttestationMessage } from "@midpoint/core/message";
import { dealPda } from "@midpoint/core/pda";
import { type DealAccount, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { AmountError, formatBps, formatPrice, formatUnits, formatUsdc, parseUnits } from "@/lib/amounts";
import { defaultMaxPayment, expectedPayment, randomDealId, suggestedMinProceeds } from "@/lib/deal-math";
import { describeFailure, findProgramError } from "@/lib/program-errors";
import { ConfigError, explorerUrl, parsePublicConfig } from "@/lib/public-config";
import { savingsFromQuote } from "@/lib/savings";
import { fromBase64, planTake, TakeCheckError } from "@/lib/take";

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

  it("formats without floating point", () => {
    expect(formatUnits(1_250_500_000n, 6)).toBe("1,250.5");
    expect(formatUnits(1_999_999n, 6, 2)).toBe("1.99");
    expect(formatUnits(2n ** 64n - 1n, 0)).toBe("18,446,744,073,709,551,615");
    expect(formatUsdc(40_061_000_000n)).toBe("$40,061.00");
    expect(formatUsdc(460_034n)).toBe("$0.46");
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
    issuedAt: 1_797_000_100n,
    expiresAt: 1_797_000_280n,
  };
  const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
  const attestation = (m: AttestationMessage = message) => ({
    messageB64: b64(encodeMessage(m)),
    signatureB64: b64(new Uint8Array(64).fill(9)),
    attesterPubkey: base58Encode(new Uint8Array(32).fill(3)),
  });
  const payment = paymentUsdc({
    tokenAmount: deal.tokenAmount,
    tokenDecimals: 5,
    priceUsdE18: message.priceUsdE18,
    discountBps: 300,
  });
  const plan = (over: Partial<Parameters<typeof planTake>[0]> = {}) =>
    planTake({
      attestation: attestation(),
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
    expect(code(() => plan({ maxPaymentUsdc: payment - 1n }))).toBe("MaxPaymentExceeded");
    expect(code(() => plan({ deal: { ...deal, minProceedsUsdc: payment + 1n } }))).toBe("MinProceedsNotMet");
    expect(code(() => plan({ attestation: { ...attestation(), messageB64: "AAAA" } }))).toBe("MessageInvalid");
  });

  it("decodes base64", () => {
    expect(Array.from(fromBase64("AP8="))).toEqual([0, 255]);
  });
});

describe("dealAddressFrom", () => {
  const DEAL = "va72KTN6W2FGgRnqWbCxJfNe2swo9uEdVm6MiK7YafK";
  it("reads a bare address, a deal link, an Actions URL and a dial.to Blink", async () => {
    const { dealAddressFrom } = await import("@/lib/deal-link");
    expect(dealAddressFrom(` ${DEAL} `)).toBe(DEAL);
    expect(dealAddressFrom(`https://midpoint.example/d/${DEAL}`)).toBe(DEAL);
    expect(dealAddressFrom(`https://midpoint.example/d/${DEAL}?ref=x`)).toBe(DEAL);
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
