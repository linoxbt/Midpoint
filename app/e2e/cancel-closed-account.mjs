/**
 * Browser end to end for cancelling after the refund account was closed.
 * Wallets offer to close an empty token account, and escrowing a whole balance
 * leaves one empty. The cancel transaction must open that account again first.
 *
 * 1. The seller escrows the whole token balance in a deal; the emptied token
 *    account is closed; the seller cancels on /d/[deal] and gets every token back.
 * 2. The buyer escrows the whole USDC balance in a buy request; the emptied USDC
 *    account is closed; the buyer cancels on /b/[bid] and gets every USDC back.
 *
 *   APP_URL=http://localhost:3000 RPC_URL=<rpc the app's browser uses> \
 *   SELLER_KEYPAIR=<file> BUYER_KEYPAIR=<file> TOKEN_MINT=<mint> \
 *   [USDC_MINT=<mint>] [SHOTS=<dir>] node e2e/cancel-closed-account.mjs
 *
 * Meant for a local rehearsal validator (scripts/rehearse-local.sh): it empties
 * both wallets into escrow for a moment. The token must use classic SPL Token
 * and 6 decimals.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { chromium } from "playwright";

import { fillStable, installTestWallet, loadKeypair } from "./test-wallet.mjs";

const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`${name} is required`);
  return v;
};

const APP = env("APP_URL", "http://localhost:3000").replace(/\/$/, "");
const RPC = env("RPC_URL");
const MINT = env("TOKEN_MINT");
const USDC = env("USDC_MINT", "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const SHOTS = process.env.SHOTS ?? null;
const seller = loadKeypair(env("SELLER_KEYPAIR"));
const buyer = loadKeypair(env("BUYER_KEYPAIR"));
const sellerAddress = new PublicKey(seller.publicKey).toBase58();
const buyerAddress = new PublicKey(buyer.publicKey).toBase58();
const connection = new Connection(RPC, "confirmed");

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const ata = (owner, mint) =>
  PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBuffer(), TOKEN_PROGRAM.toBuffer(), new PublicKey(mint).toBuffer()],
    ATA_PROGRAM,
  )[0];
const balance = async (owner, mint) => {
  try {
    return BigInt((await connection.getTokenAccountBalance(ata(owner, mint), "confirmed")).value.amount);
  } catch {
    return 0n;
  }
};
const exists = async (owner, mint) => (await connection.getAccountInfo(ata(owner, mint), "confirmed")) !== null;
/** UI amount with 6 decimals, as the forms take it. */
const ui = (base) => {
  const frac = (base % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${base / 1_000_000n}${frac ? `.${frac}` : ""}`;
};

/** Closes an empty token account, as a wallet's "close empty accounts" does. */
async function closeEmptyAccount(keypair, mint) {
  const owner = Keypair.fromSecretKey(Uint8Array.from([...keypair.seed, ...keypair.publicKey]));
  const account = ata(owner.publicKey, mint);
  const tx = new Transaction().add(
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [
        { pubkey: account, isSigner: false, isWritable: true },
        { pubkey: owner.publicKey, isSigner: false, isWritable: true },
        { pubkey: owner.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([9]), // CloseAccount
    }),
  );
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = owner.publicKey;
  tx.sign(owner);
  const signature = await connection.sendRawTransaction(tx.serialize());
  await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
}

if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const errors = [];
const problems = [];

async function session(keypair, address) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`pageerror: ${e}`));
  await installTestWallet(page, { keypair, address });
  return page;
}

async function connectWallet(page, address) {
  const connected = page.locator("header").getByText(address.slice(0, 4), { exact: false });
  if (
    await connected.waitFor({ timeout: 3_000 }).then(
      () => true,
      () => false,
    )
  )
    return;
  await page.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("menuitem", { name: "Midpoint Test Wallet" }).click();
  await page.locator("header").getByText(address.slice(0, 4), { exact: false }).waitFor({ timeout: 20_000 });
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
}

async function enabled(page, name, timeout = 30_000) {
  await page.waitForFunction(
    (label) => {
      const b = [...document.querySelectorAll("button")].find((x) => x.textContent === label);
      return b && !b.disabled;
    },
    name,
    { timeout },
  );
}

// 1. A deal holding the seller's whole balance, cancelled after the account is closed.
{
  const page = await session(seller, sellerAddress);
  const held = await balance(sellerAddress, MINT);
  if (held === 0n) throw new Error("the seller holds none of the token");
  await page.goto(`${APP}/app/sell`);
  await connectWallet(page, sellerAddress);
  await fillStable(page, "#mint", MINT);
  await page.getByRole("button", { name: "Check token" }).click();
  await page.getByRole("heading", { name: "Your terms" }).waitFor({ timeout: 60_000 });
  await page.fill("#amount", ui(held));
  await enabled(page, "Escrow tokens and create deal");
  await page.getByRole("button", { name: "Escrow tokens and create deal" }).click();
  await page.getByRole("heading", { name: "Deal created" }).waitFor({ timeout: 60_000 });
  const link = (await page.locator("main span.font-mono").first().textContent())?.trim() ?? "";
  if (!link.includes("/d/")) throw new Error(`no deal link on the share panel: ${link}`);
  if ((await balance(sellerAddress, MINT)) !== 0n) problems.push("the deal did not escrow the whole token balance");

  await closeEmptyAccount(seller, MINT);
  if (await exists(sellerAddress, MINT)) throw new Error("the seller's token account is still open");
  console.log("deal escrowed the whole balance; seller's token account closed");

  await page.goto(link.replace(/^https?:\/\/[^/]+/, APP));
  await connectWallet(page, sellerAddress);
  await enabled(page, "Cancel deal and return tokens");
  await page.getByRole("button", { name: "Cancel deal and return tokens" }).click();
  await page.getByText("Cancelled", { exact: true }).first().waitFor({ timeout: 60_000 });
  await shot(page, "c1-deal-cancelled");
  const back = await balance(sellerAddress, MINT);
  if (back !== held) problems.push(`cancel returned ${back} token base units, expected ${held}`);
  else console.log(`deal cancelled: ${back} token base units back in a reopened account`);
}

// 2. A buy request escrowing the buyer's whole USDC balance, cancelled after the account is closed.
{
  const page = await session(buyer, buyerAddress);
  const held = await balance(buyerAddress, USDC);
  if (held === 0n) throw new Error("the buyer holds no USDC");
  await page.goto(`${APP}/app/buy`);
  await connectWallet(page, buyerAddress);
  await fillStable(page, "#mint", MINT);
  await page.getByRole("button", { name: "Check token" }).click();
  await page.getByRole("heading", { name: "Your terms" }).waitFor({ timeout: 60_000 });
  await page.fill("#amount", "1");
  await page.fill("#max", ui(held));
  await enabled(page, "Escrow USDC and place request");
  await page.getByRole("button", { name: "Escrow USDC and place request" }).click();
  await page.getByRole("heading", { name: "Request placed" }).waitFor({ timeout: 60_000 });
  const link = (await page.getByTestId("bid-link").textContent())?.trim() ?? "";
  if (!link.includes("/b/")) throw new Error(`no request link on the share panel: ${link}`);
  if ((await balance(buyerAddress, USDC)) !== 0n) problems.push("the request did not escrow the whole USDC balance");

  await closeEmptyAccount(buyer, USDC);
  if (await exists(buyerAddress, USDC)) throw new Error("the buyer's USDC account is still open");
  console.log("request escrowed the whole balance; buyer's USDC account closed");

  await page.goto(link.replace(/^https?:\/\/[^/]+/, APP));
  await connectWallet(page, buyerAddress);
  await enabled(page, "Cancel request and return USDC");
  await page.getByRole("button", { name: "Cancel request and return USDC" }).click();
  await page.getByText("Cancelled", { exact: true }).first().waitFor({ timeout: 60_000 });
  await shot(page, "c2-request-cancelled");
  const back = await balance(buyerAddress, USDC);
  if (back !== held) problems.push(`cancel returned ${back} USDC base units, expected ${held}`);
  else console.log(`request cancelled: ${back} USDC base units back in a reopened account`);
}

problems.push(...errors);
await browser.close();
if (problems.length) {
  console.error(`FAILED:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log("OK: both cancels reopened the closed account and returned the full escrow");
