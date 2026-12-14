/**
 * Local rehearsal only: on a solana-test-validator running the devnet build
 * (see scripts/rehearse-local.sh), give a seller a fresh test token and a
 * buyer stand-in devnet USDC, so the browser flow can be exercised without
 * devnet SOL. Refuses any RPC that is not on this machine.
 *
 *   pnpm --filter @midpoint/scripts local-fund -- --rpc http://127.0.0.1:8899 \
 *     --usdc-authority <keypair> --seller <pubkey> --buyer <pubkey> [--out <file>]
 *
 * The USDC mint at the devnet address is preloaded by rehearse-local.sh with
 * --usdc-authority as its mint authority; on real devnet only Circle can mint.
 */
import { initializeMint2, MINT_SIZE, mintTo, setMintAuthority, TOKEN_PROGRAM_ID } from "./spl";
import { writeFileSync } from "node:fs";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { createAssociatedTokenAccountIdempotent } from "@midpoint/core/instructions";
import { associatedTokenAddress } from "@midpoint/core/pda";
import { SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { connect, loadKeypair, main, parseArgs, required, send } from "./lib";

const TOKEN_DECIMALS = 6;
const SELLER_TOKENS = 1_000_000n * 10n ** BigInt(TOKEN_DECIMALS);
const BUYER_USDC = 1_000n * 1_000_000n;
const SOL_EACH = 5;

main(async () => {
  const args = parseArgs();
  args.set("local-validator", "true");
  const { connection } = await connect(args);
  const authority = loadKeypair(required(args, "usdc-authority"));
  const seller = required(args, "seller");
  const buyer = required(args, "buyer");
  if (!isBase58Pubkey(seller) || !isBase58Pubkey(buyer)) throw new Error("--seller and --buyer must be public keys");
  const usdc = CLUSTER_INFO.devnet.usdcMint;

  for (const who of [authority.publicKey.toBase58(), seller, buyer]) {
    const sig = await connection.requestAirdrop(new PublicKey(who), SOL_EACH * LAMPORTS_PER_SOL);
    await connection.confirmTransaction(sig, "confirmed");
  }

  // A token that passes the program's rules: mint authority revoked after minting, no freeze authority.
  const mint = Keypair.generate();
  const rent = await connection.getMinimumBalanceForRentExemption(MINT_SIZE);
  const sellerAta = associatedTokenAddress(seller, mint.publicKey.toBase58(), SPL_TOKEN_PROGRAM_ID);
  await send(
    connection,
    [
      SystemProgram.createAccount({
        fromPubkey: authority.publicKey,
        newAccountPubkey: mint.publicKey,
        lamports: rent,
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      initializeMint2(mint.publicKey, TOKEN_DECIMALS, authority.publicKey, null),
      createAssociatedTokenAccountIdempotent({
        payer: authority.publicKey.toBase58(),
        owner: seller,
        mint: mint.publicKey.toBase58(),
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
      }),
      mintTo(mint.publicKey, new PublicKey(sellerAta), authority.publicKey, SELLER_TOKENS),
      setMintAuthority(mint.publicKey, authority.publicKey, null),
    ],
    [authority, mint],
  );

  const buyerUsdc = associatedTokenAddress(buyer, usdc, SPL_TOKEN_PROGRAM_ID);
  await send(
    connection,
    [
      createAssociatedTokenAccountIdempotent({
        payer: authority.publicKey.toBase58(),
        owner: buyer,
        mint: usdc,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
      }),
      mintTo(new PublicKey(usdc), new PublicKey(buyerUsdc), authority.publicKey, BUYER_USDC),
    ],
    [authority],
  );

  const result = {
    tokenMint: mint.publicKey.toBase58(),
    tokenDecimals: TOKEN_DECIMALS,
    sellerTokens: SELLER_TOKENS.toString(),
    buyerUsdc: BUYER_USDC.toString(),
  };
  console.log(JSON.stringify(result));
  const out = args.get("out");
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
});
