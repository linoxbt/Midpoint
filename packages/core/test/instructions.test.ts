/**
 * Instruction builders against the committed IDL (the program's own
 * `anchor build` output): discriminators, account order and flags, and
 * argument bytes from an independent IDL-driven Borsh encoder.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";

import { base58Decode, base58Encode } from "../src/base58";
import {
  cancel,
  cancelBid,
  cancelBidTransactionInstructions,
  cancelTransactionInstructions,
  createBid,
  createBidTransactionInstructions,
  createDealTransactionInstructions,
  createdAssociatedAccount,
  fillBid,
  fillBidTransactionInstructions,
  createAssociatedTokenAccountIdempotent,
  createDeal,
  discriminator,
  ed25519Verify,
  initializeConfig,
  type Instruction,
  legacyTransactionSize,
  MAX_TRANSACTION_BYTES,
  programDataAddress,
  recoverAttester,
  setComputeUnitLimit,
  setConfig,
  take,
  takeTransactionInstructions,
  withoutExistingAccountCreations,
} from "../src/instructions";
import type { AttestationArgs } from "../src/message";
import { associatedTokenAddress, bidPda, bidVaultPda, configPda, createProgramAddress, dealPda, isOnCurve, vaultPda } from "../src/pda";
import { decodeBid, decodeDeal, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "../src/solana";

interface IdlAccount {
  name: string;
  writable?: boolean;
  signer?: boolean;
  address?: string;
  pda?: unknown;
}
type IdlType = string | { option: IdlType } | { array: [IdlType, number] } | { defined: { name: string } };
interface Idl {
  address: string;
  instructions: { name: string; discriminator: number[]; accounts: IdlAccount[]; args: { name: string; type: IdlType }[] }[];
  types: { name: string; type: { kind: string; fields: { name: string; type: IdlType }[] } }[];
}
const idl = JSON.parse(readFileSync(fileURLToPath(new URL("../idl/midpoint.json", import.meta.url)), "utf8")) as Idl;
const fixtures = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/accounts.json", import.meta.url)), "utf8")) as {
  programId: string;
  config: { address: string };
  deals: { name: string; address: string; dataBase64: string }[];
  bids: { name: string; address: string; dataBase64: string }[];
};

const PROGRAM = idl.address;
const ADDR = (n: number) => base58Encode(new Uint8Array(32).fill(n));

/** Independent Borsh encoder driven by IDL types. */
function borsh(type: IdlType, value: unknown): number[] {
  const le = (v: bigint, n: number) => Array.from({ length: n }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn));
  if (typeof type === "string") {
    switch (type) {
      case "u8":
      case "bool":
        return [Number(value)];
      case "u16":
        return le(BigInt(value as number), 2);
      case "u32":
        return le(BigInt(value as number), 4);
      case "u64":
        return le(value as bigint, 8);
      case "i64":
        return le(BigInt.asUintN(64, value as bigint), 8);
      case "u128":
        return le(value as bigint, 16);
      case "pubkey":
        return [...base58Decode(value as string)];
    }
    throw new Error(`unsupported type ${type}`);
  }
  if ("option" in type) return value === null || value === undefined ? [0] : [1, ...borsh(type.option, value)];
  if ("array" in type) return [...(value as Uint8Array)];
  const def = idl.types.find((t) => t.name === type.defined.name)!;
  const rec = value as Record<string, unknown>;
  return def.type.fields.flatMap((f) => borsh(f.type, rec[f.name]));
}

function expectMatchesIdl(name: string, built: Instruction, args: Record<string, unknown>): void {
  const def = idl.instructions.find((i) => i.name === name)!;
  expect(built.programId).toBe(PROGRAM);
  expect([...discriminator(name)]).toEqual(def.discriminator);
  expect(built.keys).toHaveLength(def.accounts.length);
  def.accounts.forEach((a, i) => {
    const k = built.keys[i]!;
    expect({ name: a.name, w: k.isWritable, s: k.isSigner }).toEqual({ name: a.name, w: !!a.writable, s: !!a.signer });
    if (a.address) expect({ name: a.name, pubkey: k.pubkey }).toEqual({ name: a.name, pubkey: a.address });
  });
  const expected = [...def.discriminator, ...def.args.flatMap((a) => borsh(a.type, args[a.name]))];
  expect([...built.data]).toEqual(expected);
}

const attestation: AttestationArgs = {
  priceUsdE18: (1n << 100n) + 12345n,
  liquidityUsdCents: 24_027_809n,
  poolCount: 2,
  poolsHash: Uint8Array.from({ length: 32 }, (_, i) => i * 7),
  method: 1,
  flags: 0,
  windowSecs: 1800,
  issuedAt: 1_797_090_960n,
  expiresAt: 1_797_091_140n,
};
const attestationIdl = {
  price_usd_e18: attestation.priceUsdE18,
  liquidity_usd_cents: attestation.liquidityUsdCents,
  pool_count: attestation.poolCount,
  pools_hash: attestation.poolsHash,
  method: attestation.method,
  flags: attestation.flags,
  window_secs: attestation.windowSecs,
  issued_at: attestation.issuedAt,
  expires_at: attestation.expiresAt,
};

describe("PDAs", () => {
  it("derive the config and deal addresses the program created in LiteSVM", () => {
    expect(fixtures.programId).toBe(PROGRAM);
    expect(configPda(PROGRAM)[0]).toBe(fixtures.config.address);
    for (const f of fixtures.deals) {
      const deal = decodeDeal(Uint8Array.from(Buffer.from(f.dataBase64, "base64")));
      const [address, bump] = dealPda(PROGRAM, deal.seller, deal.dealId);
      expect(address).toBe(f.address);
      expect(bump).toBe(deal.bump);
      expect(vaultPda(PROGRAM, address)[1]).toBe(deal.vaultBump);
    }
    for (const f of fixtures.bids) {
      const bid = decodeBid(Uint8Array.from(Buffer.from(f.dataBase64, "base64")));
      const [address, bump] = bidPda(PROGRAM, bid.buyer, bid.bidId);
      expect(address).toBe(f.address);
      expect(bump).toBe(bid.bump);
      expect(bidVaultPda(PROGRAM, address)[1]).toBe(bid.vaultBump);
    }
  });

  it("matches addresses computed by the Solana CLIs", () => {
    // spl-token address --verbose --owner 7xKX…gAsU --token EPjF…Dt1v
    expect(
      associatedTokenAddress(
        "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        SPL_TOKEN_PROGRAM_ID,
      ),
    ).toBe("C4PRXFV6Gf5mytVZb6RoeLsG8CjcFWzR2EJ3dvwPTUJH");
    expect(associatedTokenAddress(ADDR(1), ADDR(2), SPL_TOKEN_PROGRAM_ID)).not.toBe(
      associatedTokenAddress(ADDR(1), ADDR(2), TOKEN_2022_PROGRAM_ID),
    );
    // solana find-program-derived-address BPFLoaderUpgradeab1e… pubkey:<program id>
    expect(programDataAddress(PROGRAM)).toBe("23QdrYtXfnNC46pUgZ1e6vakkj5guNpXMtGvPNLXyegL");
  });

  it("never returns an on-curve address", () => {
    const pk = ed25519.getPublicKey(new Uint8Array(32).fill(3));
    expect(isOnCurve(pk)).toBe(true);
    for (let i = 0; i < 50; i++) {
      const a = createProgramAddress([Uint8Array.of(i)], PROGRAM);
      if (a !== null) expect(isOnCurve(base58Decode(a))).toBe(false);
    }
  });
});

describe("Midpoint instructions match the IDL", () => {
  it("initialize_config", () => {
    const built = initializeConfig({ programId: PROGRAM, authority: ADDR(1), attester: ADDR(2), usdcMint: ADDR(3) });
    expectMatchesIdl("initialize_config", built, { attester: ADDR(2), usdc_mint: ADDR(3) });
    expect(built.keys[1]!.pubkey).toBe(fixtures.config.address);
  });

  it("recover_attester", () => {
    const built = recoverAttester({ programId: PROGRAM, authority: ADDR(1), attester: ADDR(2) });
    expectMatchesIdl("recover_attester", built, { attester: ADDR(2) });
    expect(built.keys[1]!.pubkey).toBe(fixtures.config.address);
    expect(built.keys[3]!.pubkey).toBe(programDataAddress(PROGRAM));
  });

  it("set_config with every combination of options", () => {
    for (const attester of [null, ADDR(4)])
      for (const paused of [null, true, false])
        for (const newAdmin of [null, ADDR(5)]) {
          const built = setConfig({ programId: PROGRAM, admin: ADDR(1), attester, paused, newAdmin });
          expectMatchesIdl("set_config", built, { attester, paused: paused === null ? null : paused ? 1 : 0, admin: newAdmin });
        }
  });

  it("create_deal, with and without a named buyer", () => {
    for (const allowedBuyer of [null, ADDR(9)]) {
      const p = {
        programId: PROGRAM,
        seller: ADDR(1),
        dealId: 0xfedcba9876543210n,
        tokenMint: ADDR(2),
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        tokenAmount: 123_456_789n,
        minProceedsUsdc: 5_000_000n,
        discountBps: 300,
        expiresAt: -5n,
        allowedBuyer,
      };
      const built = createDeal(p);
      expectMatchesIdl("create_deal", built, {
        deal_id: p.dealId,
        token_amount: p.tokenAmount,
        min_proceeds_usdc: p.minProceedsUsdc,
        discount_bps: p.discountBps,
        expires_at: p.expiresAt,
        allowed_buyer: allowedBuyer,
      });
      const [deal] = dealPda(PROGRAM, p.seller, p.dealId);
      expect(built.keys[2]!.pubkey).toBe(deal);
      expect(built.keys[4]!.pubkey).toBe(vaultPda(PROGRAM, deal)[0]);
      expect(built.keys[5]!.pubkey).toBe(associatedTokenAddress(p.seller, p.tokenMint, p.tokenProgram));
    }
  });

  it("take", () => {
    const built = take({
      programId: PROGRAM,
      buyer: ADDR(1),
      deal: ADDR(2),
      seller: ADDR(3),
      tokenMint: ADDR(4),
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      usdcMint: ADDR(5),
      maxPaymentUsdc: 99_000_000n,
      args: attestation,
    });
    expectMatchesIdl("take", built, { max_payment_usdc: 99_000_000n, args: attestationIdl });
    expect(built.keys[8]!.pubkey).toBe(associatedTokenAddress(ADDR(1), ADDR(5), SPL_TOKEN_PROGRAM_ID));
    expect(built.keys[9]!.pubkey).toBe(associatedTokenAddress(ADDR(3), ADDR(5), SPL_TOKEN_PROGRAM_ID));
  });

  it("cancel", () => {
    const built = cancel({ programId: PROGRAM, seller: ADDR(1), deal: ADDR(2), tokenMint: ADDR(4), tokenProgram: SPL_TOKEN_PROGRAM_ID });
    expectMatchesIdl("cancel", built, {});
  });

  it("create_bid, with and without a named seller", () => {
    for (const allowedSeller of [null, ADDR(9)]) {
      const p = {
        programId: PROGRAM,
        buyer: ADDR(1),
        bidId: 0x0123456789abcdefn,
        tokenMint: ADDR(2),
        usdcMint: ADDR(5),
        tokenAmount: 987_654_321n,
        maxPaymentUsdc: 7_000_000n,
        discountBps: 450,
        expiresAt: 1_797_091_140n,
        allowedSeller,
      };
      const built = createBid(p);
      expectMatchesIdl("create_bid", built, {
        bid_id: p.bidId,
        token_amount: p.tokenAmount,
        max_payment_usdc: p.maxPaymentUsdc,
        discount_bps: p.discountBps,
        expires_at: p.expiresAt,
        allowed_seller: allowedSeller,
      });
      const [bid] = bidPda(PROGRAM, p.buyer, p.bidId);
      expect(built.keys[2]!.pubkey).toBe(bid);
      expect(built.keys[5]!.pubkey).toBe(bidVaultPda(PROGRAM, bid)[0]);
      expect(built.keys[6]!.pubkey).toBe(associatedTokenAddress(p.buyer, p.usdcMint, SPL_TOKEN_PROGRAM_ID));
    }
  });

  it("fill_bid", () => {
    const built = fillBid({
      programId: PROGRAM,
      seller: ADDR(1),
      bid: ADDR(2),
      buyer: ADDR(3),
      tokenMint: ADDR(4),
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      usdcMint: ADDR(5),
      minProceedsUsdc: 42_000_000n,
      args: attestation,
    });
    expectMatchesIdl("fill_bid", built, { min_proceeds_usdc: 42_000_000n, args: attestationIdl });
    expect(built.keys[5]!.pubkey).toBe(bidVaultPda(PROGRAM, ADDR(2))[0]);
    expect(built.keys[6]!.pubkey).toBe(associatedTokenAddress(ADDR(1), ADDR(4), TOKEN_2022_PROGRAM_ID));
    expect(built.keys[7]!.pubkey).toBe(associatedTokenAddress(ADDR(3), ADDR(4), TOKEN_2022_PROGRAM_ID));
    expect(built.keys[9]!.pubkey).toBe(associatedTokenAddress(ADDR(1), ADDR(5), SPL_TOKEN_PROGRAM_ID));
    expect(built.keys[10]!.pubkey).toBe(associatedTokenAddress(ADDR(3), ADDR(5), SPL_TOKEN_PROGRAM_ID));
  });

  it("cancel_bid", () => {
    const built = cancelBid({ programId: PROGRAM, buyer: ADDR(1), bid: ADDR(2), usdcMint: ADDR(5) });
    expectMatchesIdl("cancel_bid", built, {});
    expect(built.keys[2]!.pubkey).toBe(bidVaultPda(PROGRAM, ADDR(2))[0]);
    // No Config account (audit B4): a refund never depends on reading it.
    expect(built.keys.map((k) => k.pubkey)).not.toContain(configPda(PROGRAM)[0]);
  });

  it("orders the fill_bid transaction: compute budget, two ATAs paid by the seller, verify, fill", () => {
    const list = fillBidTransactionInstructions({
      programId: PROGRAM,
      seller: ADDR(1),
      bid: ADDR(2),
      buyer: ADDR(3),
      tokenMint: ADDR(4),
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      usdcMint: ADDR(5),
      minProceedsUsdc: 1n,
      args: attestation,
      attesterPubkey: new Uint8Array(32).fill(1),
      signature: new Uint8Array(64),
      message: new Uint8Array(232),
    });
    expect(list.map((i) => i.programId)).toEqual([
      "ComputeBudget111111111111111111111111111111",
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      "Ed25519SigVerify111111111111111111111111111",
      PROGRAM,
    ]);
    // The seller pays for all three: the buyer's token account, the seller's
    // USDC account, and the buyer's USDC account for the refund.
    for (const i of [1, 2, 3]) expect(list[i]!.keys[0]!.pubkey).toBe(ADDR(1));
    expect(list[1]!.keys[1]!.pubkey).toBe(associatedTokenAddress(ADDR(3), ADDR(4), SPL_TOKEN_PROGRAM_ID));
    expect(list[2]!.keys[1]!.pubkey).toBe(associatedTokenAddress(ADDR(1), ADDR(5), SPL_TOKEN_PROGRAM_ID));
    expect(list[3]!.keys[1]!.pubkey).toBe(associatedTokenAddress(ADDR(3), ADDR(5), SPL_TOKEN_PROGRAM_ID));
  });

  it("covers every instruction in the IDL", () => {
    expect(idl.instructions.map((i) => i.name).sort()).toEqual([
      "accept_admin",
      "cancel",
      "cancel_bid",
      "create_bid",
      "create_deal",
      "fill_bid",
      "initialize_config",
      "migrate_config",
      "recover_attester",
      "set_config",
      "take",
    ]);
  });
});

describe("Ed25519 verify and the take transaction", () => {
  it("lays out one self-referencing signature as ed25519.rs requires", () => {
    const seed = new Uint8Array(32).fill(5);
    const pk = ed25519.getPublicKey(seed);
    const msg = new Uint8Array(232).fill(9);
    const sig = ed25519.sign(msg, seed);
    const { data, keys, programId } = ed25519Verify(pk, sig, msg);
    expect(programId).toBe("Ed25519SigVerify111111111111111111111111111");
    expect(keys).toEqual([]);
    const v = new DataView(data.buffer);
    const u16 = (at: number) => v.getUint16(at, true);
    expect([data[0], data[1]]).toEqual([1, 0]);
    expect([u16(2), u16(4), u16(6), u16(8), u16(10), u16(12), u16(14)]).toEqual([48, 0xffff, 16, 0xffff, 112, 232, 0xffff]);
    expect(data.slice(16, 48)).toEqual(pk);
    expect(data.slice(48, 112)).toEqual(sig);
    expect(data.slice(112)).toEqual(msg);
    expect(data.length).toBe(112 + 232);
  });

  it("orders the take transaction: compute budget, two ATAs, verify, take", () => {
    const list = takeTransactionInstructions({
      programId: PROGRAM,
      buyer: ADDR(1),
      deal: ADDR(2),
      seller: ADDR(3),
      tokenMint: ADDR(4),
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      usdcMint: ADDR(5),
      maxPaymentUsdc: 1n,
      args: attestation,
      attesterPubkey: new Uint8Array(32).fill(1),
      signature: new Uint8Array(64),
      message: new Uint8Array(232),
    });
    expect(list.map((i) => i.programId)).toEqual([
      "ComputeBudget111111111111111111111111111111",
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      "Ed25519SigVerify111111111111111111111111111",
      PROGRAM,
    ]);
    expect([...setComputeUnitLimit(120_000).data]).toEqual([2, 0xc0, 0xd4, 0x01, 0x00]);
    const ata = createAssociatedTokenAccountIdempotent({
      payer: ADDR(1),
      owner: ADDR(3),
      mint: ADDR(5),
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
    });
    expect([...ata.data]).toEqual([1]);
    expect(ata.keys[1]!.pubkey).toBe(associatedTokenAddress(ADDR(3), ADDR(5), SPL_TOKEN_PROGRAM_ID));
  });
});

describe("cancel transactions recreate a closed account first", () => {
  it("cancel: the seller's token account for the deal's mint and token program, paid by the seller", () => {
    for (const tokenProgram of [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      const p = { programId: PROGRAM, seller: ADDR(1), deal: ADDR(2), tokenMint: ADDR(4), tokenProgram };
      const list = cancelTransactionInstructions(p);
      expect(list.map((i) => i.programId)).toEqual(["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", PROGRAM]);
      expect(list[0]).toEqual(createAssociatedTokenAccountIdempotent({ payer: ADDR(1), owner: ADDR(1), mint: ADDR(4), tokenProgram }));
      expect(list[0]!.keys[5]!.pubkey).toBe(tokenProgram);
      // The account it creates is the one cancel pays into.
      expect(createdAssociatedAccount(list[0]!)).toBe(list[1]!.keys[4]!.pubkey);
      expect(list[1]).toEqual(cancel(p));
    }
  });

  it("cancel_bid: the buyer's USDC account under the classic token program, paid by the buyer", () => {
    const p = { programId: PROGRAM, buyer: ADDR(1), bid: ADDR(2), usdcMint: ADDR(5) };
    const list = cancelBidTransactionInstructions(p);
    expect(list[0]).toEqual(
      createAssociatedTokenAccountIdempotent({ payer: ADDR(1), owner: ADDR(1), mint: ADDR(5), tokenProgram: SPL_TOKEN_PROGRAM_ID }),
    );
    expect(createdAssociatedAccount(list[0]!)).toBe(list[1]!.keys[4]!.pubkey);
    expect(list[1]).toEqual(cancelBid(p));
  });

  it("drops creations only for accounts that exist, never another instruction", () => {
    const list = cancelTransactionInstructions({
      programId: PROGRAM,
      seller: ADDR(1),
      deal: ADDR(2),
      tokenMint: ADDR(4),
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
    });
    const ata = createdAssociatedAccount(list[0]!)!;
    expect(withoutExistingAccountCreations(list, (a) => a === ata)).toEqual([list[1]]);
    expect(withoutExistingAccountCreations(list, () => false)).toEqual(list);
    // Every account of cancel itself "exists": nothing but the creation may go.
    expect(withoutExistingAccountCreations(list, () => true)).toEqual([list[1]]);
    expect(createdAssociatedAccount(setComputeUnitLimit(1))).toBeNull();
  });
});

describe("create transactions open the account the other side will pay into", () => {
  it("create_deal: the seller's USDC account, then the deal", () => {
    const p = {
      programId: PROGRAM,
      seller: ADDR(1),
      dealId: 7n,
      tokenMint: ADDR(4),
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      tokenAmount: 1n,
      minProceedsUsdc: 1n,
      discountBps: 300,
      expiresAt: 1n,
      allowedBuyer: null,
      usdcMint: ADDR(5),
    };
    const list = createDealTransactionInstructions(p);
    expect(list[0]).toEqual(
      createAssociatedTokenAccountIdempotent({ payer: ADDR(1), owner: ADDR(1), mint: ADDR(5), tokenProgram: SPL_TOKEN_PROGRAM_ID }),
    );
    expect(list[1]).toEqual(createDeal(p));
  });

  it("create_bid: the buyer's account for the token, under its token program, then the bid", () => {
    const p = {
      programId: PROGRAM,
      buyer: ADDR(1),
      bidId: 7n,
      tokenMint: ADDR(4),
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      usdcMint: ADDR(5),
      tokenAmount: 1n,
      maxPaymentUsdc: 1n,
      discountBps: 300,
      expiresAt: 1n,
      allowedSeller: null,
    };
    const list = createBidTransactionInstructions(p);
    expect(createdAssociatedAccount(list[0]!)).toBe(associatedTokenAddress(ADDR(1), ADDR(4), TOKEN_2022_PROGRAM_ID));
    expect(list[0]!.keys[5]!.pubkey).toBe(TOKEN_2022_PROGRAM_ID);
    expect(list[1]).toEqual(createBid(p));
  });
});

describe("transaction sizes stay under the 1,232-byte limit", () => {
  // Distinct, realistic 32-byte keys for every party and account.
  const key = (n: number) => base58Encode(ed25519.getPublicKey(new Uint8Array(32).fill(n)));
  const [seller, buyer, deal, bid, mint, usdc] = [11, 12, 13, 14, 15, 16].map(key) as [string, string, string, string, string, string];
  const sig = { attesterPubkey: new Uint8Array(32).fill(1), signature: new Uint8Array(64), message: new Uint8Array(232) };
  const ataOf = (owner: string, m: string, program: string) => associatedTokenAddress(owner, m, program);

  const cases = (tokenProgram: string) => {
    const fill = fillBidTransactionInstructions({
      programId: PROGRAM,
      seller,
      bid,
      buyer,
      tokenMint: mint,
      tokenProgram,
      usdcMint: usdc,
      minProceedsUsdc: 1n,
      args: attestation,
      ...sig,
    });
    const take = takeTransactionInstructions({
      programId: PROGRAM,
      buyer,
      deal,
      seller,
      tokenMint: mint,
      tokenProgram,
      usdcMint: usdc,
      maxPaymentUsdc: 1n,
      args: attestation,
      ...sig,
    });
    return {
      fill: legacyTransactionSize(fill, seller),
      // The buyer closed the token account placing the request opened; both USDC accounts exist.
      fillTokenAccountMissing: legacyTransactionSize(
        withoutExistingAccountCreations(fill, (a) => a !== ataOf(buyer, mint, tokenProgram)),
        seller,
      ),
      // The usual fill: placing the request opened the buyer's token account.
      fillAllExist: legacyTransactionSize(
        withoutExistingAccountCreations(fill, () => true),
        seller,
      ),
      take: legacyTransactionSize(take, buyer),
      // The usual take: creating the deal opened the seller's USDC account; the buyer has no token account yet.
      takeUsual: legacyTransactionSize(
        withoutExistingAccountCreations(take, (a) => a !== ataOf(buyer, mint, tokenProgram)),
        buyer,
      ),
      cancel: legacyTransactionSize(
        cancelTransactionInstructions({ programId: PROGRAM, seller, deal, tokenMint: mint, tokenProgram }),
        seller,
      ),
      cancelBid: legacyTransactionSize(cancelBidTransactionInstructions({ programId: PROGRAM, buyer, bid, usdcMint: usdc }), buyer),
    };
  };

  it("measures every transaction the app sends, for classic and Token-2022 mints", () => {
    // Exact sizes, so a change that grows a transaction shows up here.
    expect(cases(SPL_TOKEN_PROGRAM_ID)).toEqual({
      fill: 1176,
      fillTokenAccountMissing: 1156,
      fillAllExist: 1082,
      take: 1133,
      takeUsual: 1123,
      cancel: 417,
      cancelBid: 417,
    });
    expect(cases(TOKEN_2022_PROGRAM_ID)).toEqual({
      fill: 1208,
      fillTokenAccountMissing: 1188,
      fillAllExist: 1114,
      take: 1165,
      takeUsual: 1155,
      cancel: 417,
      cancelBid: 417,
    });
    for (const program of [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      for (const size of Object.values(cases(program))) expect(size).toBeLessThanOrEqual(MAX_TRANSACTION_BYTES);
    }
  });
});
