/**
 * Devnet end-to-end check (Phase 4 exit): a fresh test token, a deal for it,
 * and a signed price from a running app's /api/attest. With --buyer, it also
 * settles the deal (the buyer needs devnet USDC from faucet.circle.com).
 *
 *   pnpm --filter @midpoint/scripts devnet-e2e -- \
 *     --program-id <ID> --seller ~/midpoint-keys/seller.json \
 *     [--app http://localhost:3000] [--buyer ~/midpoint-keys/buyer.json] [--rpc <URL>]
 *
 * The test token has 6 decimals, its mint authority revoked after minting and
 * no freeze authority, so it passes the program's token rules. In fixture
 * mode its price comes from the recorded BONK market (simulated test data).
 */
import { createInitializeMint2Instruction, createMintToInstruction, createSetAuthorityInstruction, AuthorityType, getMinimumBalanceForRentExemptMint, MINT_SIZE, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";

import { base58Decode } from "@midpoint/core/base58";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { createAssociatedTokenAccountIdempotent, createDeal, takeTransactionInstructions } from "@midpoint/core/instructions";
import { paymentUsdc } from "@midpoint/core/math";
import { decodeMessage } from "@midpoint/core/message";
import { associatedTokenAddress, configPda, dealPda } from "@midpoint/core/pda";
import { activeAttester, decodeConfig, decodeDeal, SPL_TOKEN_PROGRAM_ID } from "@midpoint/core/solana";

import { connect, explorerTx, loadKeypair, main, parseArgs, required, send } from "./lib";

const DECIMALS = 6;
const TOKENS = 1_000_000n * 10n ** BigInt(DECIMALS); // one million whole tokens
const DISCOUNT_BPS = 300;
const MIN_PROCEEDS_USDC = 1_000_000n; // 1 USDC

interface AttestOk {
  messageB64: string;
  signatureB64: string;
  attesterPubkey: string;
  expiresAt: number;
  simulated: boolean;
  guardReport: { priceUsd: string; priceUsdE18: string; poolCount: number; flags: number; notes: string[] };
}

main(async () => {
  const args = parseArgs();
  const { cluster, connection } = await connect(args);
  if (cluster !== "devnet") throw new Error("devnet-e2e runs on devnet only");
  const programId = required(args, "program-id");
  const app = (args.get("app") ?? "http://localhost:3000").replace(/\/+$/, "");
  const seller = loadKeypair(required(args, "seller"));
  const sellerKey = seller.publicKey.toBase58();
  const usdcMint = CLUSTER_INFO.devnet.usdcMint;

  // 1. Test token: create, mint to the seller, revoke the mint authority.
  const mint = Keypair.generate();
  const mintKey = mint.publicKey.toBase58();
  const sellerAta = associatedTokenAddress(sellerKey, mintKey, SPL_TOKEN_PROGRAM_ID);
  const rent = await getMinimumBalanceForRentExemptMint(connection);
  const sig1 = await send(
    connection,
    [
      SystemProgram.createAccount({ fromPubkey: seller.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeMint2Instruction(mint.publicKey, DECIMALS, seller.publicKey, null),
      createAssociatedTokenAccountIdempotent({ payer: sellerKey, owner: sellerKey, mint: mintKey, tokenProgram: SPL_TOKEN_PROGRAM_ID }),
      createMintToInstruction(mint.publicKey, new PublicKey(sellerAta), seller.publicKey, TOKENS),
      createSetAuthorityInstruction(mint.publicKey, seller.publicKey, AuthorityType.MintTokens, null),
    ],
    [seller, mint],
  );
  console.log(`test token ${mintKey} (mint authority revoked): ${explorerTx(cluster, sig1)}`);

  // 2. Deal.
  const buyerKp = args.has("buyer") ? loadKeypair(required(args, "buyer")) : null;
  const dealId = BigInt(Date.now());
  const [deal] = dealPda(programId, sellerKey, dealId);
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const sig2 = await send(
    connection,
    [
      createDeal({
        programId,
        seller: sellerKey,
        dealId,
        tokenMint: mintKey,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
        tokenAmount: TOKENS,
        minProceedsUsdc: MIN_PROCEEDS_USDC,
        discountBps: DISCOUNT_BPS,
        expiresAt,
        allowedBuyer: buyerKp?.publicKey.toBase58() ?? null,
      }),
    ],
    [seller],
  );
  console.log(`deal ${deal}: ${explorerTx(cluster, sig2)}`);

  // 3. Signed price from the app.
  const res = await fetch(`${app}/api/attest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deal }),
  });
  const body = (await res.json()) as AttestOk & { rejected?: boolean; error?: { code: string; message: string } };
  if (res.status !== 200) throw new Error(`/api/attest answered ${res.status}: ${JSON.stringify(body.error ?? body.guardReport ?? body)}`);

  const message = Buffer.from(body.messageB64, "base64");
  const signature = Buffer.from(body.signatureB64, "base64");
  const m = decodeMessage(message);
  const account = await connection.getAccountInfo(new PublicKey(deal));
  const onchain = decodeDeal(account!.data);
  // The key to trust is the program's active attester, read from chain, not
  // the one the app reports about itself.
  const configAccount = await connection.getAccountInfo(new PublicKey(configPda(programId)[0]));
  if (!configAccount) throw new Error(`program config not found for ${programId}`);
  const chainNow = (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? Math.floor(Date.now() / 1000);
  const attester = activeAttester(decodeConfig(configAccount.data), chainNow);
  const checks: [string, boolean][] = [
    ["app's key is the on-chain active attester", body.attesterPubkey === attester],
    ["signature verifies against the active attester", ed25519.verify(signature, message, base58Decode(attester))],
    ["genesis hash is devnet", m.genesisHash === CLUSTER_INFO.devnet.genesisHash],
    ["program id", m.programId === programId],
    ["deal address", m.deal === deal],
    ["token mint from chain", m.tokenMint === onchain.tokenMint],
    ["created_at from chain", m.createdAt === onchain.createdAt],
  ];
  for (const [name, ok] of checks) console.log(`  ${ok ? "ok  " : "FAIL"} ${name}`);
  if (checks.some(([, ok]) => !ok)) throw new Error("attestation does not bind the deal correctly");
  const payment = paymentUsdc({ tokenAmount: TOKENS, tokenDecimals: DECIMALS, priceUsdE18: m.priceUsdE18, discountBps: DISCOUNT_BPS });
  console.log(
    `signed: price $${body.guardReport.priceUsd} (${body.guardReport.poolCount} pools), expected payment ${Number(payment) / 1e6} USDC, expires ${new Date(body.expiresAt * 1000).toISOString()}${body.simulated ? " [SIMULATED TEST DATA]" : ""}`,
  );

  // 4. Optional settlement.
  if (!buyerKp) {
    console.log("no --buyer given: stopping before take (deal stays open; cancel or let it expire)");
    return;
  }
  const buyer = buyerKp.publicKey.toBase58();
  const maxPaymentUsdc = (payment * 101n) / 100n;
  const sig3 = await send(
    connection,
    takeTransactionInstructions({
      programId,
      buyer,
      deal,
      seller: sellerKey,
      tokenMint: mintKey,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      usdcMint,
      maxPaymentUsdc,
      args: m,
      attesterPubkey: base58Decode(attester),
      signature,
      message,
    }),
    [buyerKp],
  );
  const settled = decodeDeal((await connection.getAccountInfo(new PublicKey(deal)))!.data);
  console.log(`settled: status ${settled.status}, paid ${Number(settled.paymentUsdc) / 1e6} USDC: ${explorerTx(cluster, sig3)}`);
});
