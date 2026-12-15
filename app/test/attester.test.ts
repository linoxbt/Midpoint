import { sha256 } from "@noble/hashes/sha2.js";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import { base58Decode } from "@midpoint/core/base58";
import { configPda } from "@midpoint/core/pda";

import type { AttestOkBody, requestAttestation } from "@/lib/api";
import { requestSignedPrice } from "@/lib/signed-price";
import { readActiveAttester, TakeCheckError } from "@/lib/take";

import { signedAttestation, TEST_ATTESTER } from "./support/signed";

const PROGRAM = "8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC";
const ADMIN = "GPCFfBVrVFYruboQaRJb59DbVZZUNikddr5xAgkXLQPr";
const OLD = "BuVx1NcZQpMZs6yWYJY99d7wF3eZGZZC1WN8vwqmTvwj";
const NEXT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

/** A config account as the program lays it out, with an attester rotation scheduled for `activatesAt`. */
function config(activatesAt: bigint, current: string = OLD): Uint8Array {
  const out = new Uint8Array(8 + 32 * 3 + 2 + 32 + 8 + 32);
  out.set(sha256(new TextEncoder().encode("account:Config")).slice(0, 8), 0);
  out.set(base58Decode(ADMIN), 8);
  out.set(base58Decode(current), 40);
  out.set(base58Decode(USDC), 72);
  out[104] = 0;
  out[105] = 254;
  out.set(base58Decode(NEXT), 106);
  new DataView(out.buffer).setBigInt64(138, activatesAt, true);
  return out;
}

describe("readActiveAttester", () => {
  it("reads the attester the program accepts now, rotation included", async () => {
    const reads: string[] = [];
    const get = async (address: string) => {
      reads.push(address);
      return { owner: PROGRAM, data: config(2_000n) };
    };
    expect(await readActiveAttester(get, PROGRAM, 1_999)).toBe(OLD);
    expect(await readActiveAttester(get, PROGRAM, 2_000)).toBe(NEXT);
    expect(reads[0]).toBe(configPda(PROGRAM)[0]);
  });

  it("is null when the config is missing, foreign or unreadable", async () => {
    expect(await readActiveAttester(async () => null, PROGRAM, 0)).toBeNull();
    expect(await readActiveAttester(async () => ({ owner: ADMIN, data: config(0n) }), PROGRAM, 0)).toBeNull();
    expect(await readActiveAttester(async () => ({ owner: PROGRAM, data: new Uint8Array(10) }), PROGRAM, 0)).toBeNull();
    expect(
      await readActiveAttester(
        async () => {
          throw new Error("rpc down");
        },
        PROGRAM,
        0,
      ),
    ).toBeNull();
  });
});

describe("requestSignedPrice", () => {
  const ISSUED = 1_797_000_180n;
  const signed = {
    ...signedAttestation({
      genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
      programId: PROGRAM,
      deal: NEXT,
      tokenMint: NEXT,
      createdAt: 1_797_000_000n,
      priceUsdE18: 1n,
      liquidityUsdCents: 1n,
      poolCount: 1,
      poolsHash: new Uint8Array(32),
      method: 1,
      flags: 0,
      windowSecs: 1800,
      issuedAt: ISSUED,
      expiresAt: ISSUED + 60n,
    }),
    guardReport: {} as AttestOkBody["guardReport"],
    ageSecs: 12,
  } as unknown as AttestOkBody;
  const answer = (async () => ({ ok: true, status: 200, body: signed })) as unknown as typeof requestAttestation;
  const chain = (data: Uint8Array | null) => ({
    getAccountInfo: async () => (data ? { owner: new PublicKey(PROGRAM), data: Buffer.from(data) } : null),
  });

  it("returns the config's attester and a clock that counts the server's cache age", async () => {
    const res = await requestSignedPrice(chain(config(9_999_999_999n, TEST_ATTESTER)) as never, PROGRAM, NEXT, answer);
    expect(res.state).toBe("signed");
    if (res.state !== "signed") return;
    expect(res.attester).toBe(TEST_ATTESTER);
    expect(res.now()).toBeGreaterThanOrEqual(Number(ISSUED) + 12);
  });

  it("refuses to go on when the program's attester cannot be read", async () => {
    await expect(requestSignedPrice(chain(null) as never, PROGRAM, NEXT, answer)).rejects.toBeInstanceOf(TakeCheckError);
  });
});
