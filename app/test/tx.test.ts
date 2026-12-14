import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";

import {
  cancelTransactionInstructions,
  createdAssociatedAccount,
  fillBidTransactionInstructions,
  legacyTransactionSize,
  takeTransactionInstructions,
} from "@midpoint/core/instructions";
import { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@midpoint/core/solana";

import { pruneAccountCreations, toWeb3 } from "@/lib/tx";

const PROGRAM = Keypair.generate().publicKey.toBase58();
const key = () => Keypair.generate().publicKey.toBase58();
const args = {
  priceUsdE18: 1n << 100n,
  liquidityUsdCents: 24_027_809n,
  poolCount: 2,
  poolsHash: new Uint8Array(32).fill(7),
  method: 1,
  flags: 0,
  windowSecs: 1800,
  issuedAt: 1_797_090_960n,
  expiresAt: 1_797_091_140n,
};
const signed = { attesterPubkey: new Uint8Array(32).fill(1), signature: new Uint8Array(64), message: new Uint8Array(232) };

/** What web3.js actually serializes, with a dummy signature in the payer's slot. */
function serializedSize(instructions: ReturnType<typeof fillBidTransactionInstructions>, payer: string): number {
  const tx = new Transaction({ feePayer: new PublicKey(payer), blockhash: key(), lastValidBlockHeight: 1 });
  for (const ix of instructions) tx.add(toWeb3(ix));
  tx.addSignature(new PublicKey(payer), Buffer.alloc(64));
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
}

describe("transaction size", () => {
  it("core's count matches web3.js byte for byte, for take, fill and cancel", () => {
    for (const tokenProgram of [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      const [seller, buyer, mint, usdc] = [key(), key(), key(), key()];
      const fill = fillBidTransactionInstructions({
        programId: PROGRAM,
        seller,
        buyer,
        bid: key(),
        tokenMint: mint,
        tokenProgram,
        usdcMint: usdc,
        minProceedsUsdc: 1n,
        args,
        ...signed,
      });
      const take = takeTransactionInstructions({
        programId: PROGRAM,
        buyer,
        seller,
        deal: key(),
        tokenMint: mint,
        tokenProgram,
        usdcMint: usdc,
        maxPaymentUsdc: 1n,
        args,
        ...signed,
      });
      const cancel = cancelTransactionInstructions({ programId: PROGRAM, seller, deal: key(), tokenMint: mint, tokenProgram });
      expect(legacyTransactionSize(fill, seller)).toBe(serializedSize(fill, seller));
      expect(legacyTransactionSize(take, buyer)).toBe(serializedSize(take, buyer));
      expect(legacyTransactionSize(cancel, seller)).toBe(serializedSize(cancel, seller));
    }
  });
});

describe("pruneAccountCreations", () => {
  const [seller, mint] = [key(), key()];
  const list = cancelTransactionInstructions({
    programId: PROGRAM,
    seller,
    deal: key(),
    tokenMint: mint,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
  });
  const ata = createdAssociatedAccount(list[0]!)!;
  const rpc = (answer: (keys: PublicKey[]) => Promise<(object | null)[]>) =>
    ({ getMultipleAccountsInfo: answer }) as unknown as Parameters<typeof pruneAccountCreations>[0];

  it("drops the creation of an account that exists and keeps one that was closed", async () => {
    expect(
      await pruneAccountCreations(
        rpc(async () => [{}]),
        list,
      ),
    ).toEqual([list[1]]);
    expect(
      await pruneAccountCreations(
        rpc(async () => [null]),
        list,
      ),
    ).toEqual(list);
  });

  it("asks only about the accounts being created", async () => {
    let asked: string[] = [];
    await pruneAccountCreations(
      rpc(async (keys) => {
        asked = keys.map((k) => k.toBase58());
        return [null];
      }),
      list,
    );
    expect(asked).toEqual([ata]);
  });

  it("keeps every creation when the lookup fails", async () => {
    expect(
      await pruneAccountCreations(
        rpc(async () => {
          throw new Error("429");
        }),
        list,
      ),
    ).toEqual(list);
  });
});
