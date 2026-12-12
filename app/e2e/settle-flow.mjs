/**
 * Browser end to end: a seller creates a deal on /new, a buyer takes it on
 * /d/[deal], and a second deal is cancelled by its seller. Every transaction
 * is signed by the Wallet Standard test wallet and sent by the app itself.
 * Afterwards the chain is checked directly, not through the app.
 *
 *   APP_URL=http://localhost:3000 RPC_URL=<rpc the app's browser uses> \
 *   SELLER_KEYPAIR=<file> BUYER_KEYPAIR=<file> TOKEN_MINT=<mint> \
 *   [AMOUNT=250000] [SHOTS=<dir>] node e2e/settle-flow.mjs
 *
 * Works against devnet or a local rehearsal validator (scripts/rehearse-local.sh).
 * The seller must hold the token (6 decimals or fewer) and SOL; the buyer
 * must hold USDC and SOL.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { Connection, PublicKey } from "@solana/web3.js";
import { chromium } from "playwright";

import { installTestWallet, loadKeypair } from "./test-wallet.mjs";

const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`${name} is required`);
  return v;
};

const APP = env("APP_URL", "http://localhost:3000").replace(/\/$/, "");
const RPC = env("RPC_URL");
const MINT = env("TOKEN_MINT");
const AMOUNT = env("AMOUNT", "250000");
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

if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const errors = [];

async function session(keypair, address) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`pageerror: ${e}`));
  await installTestWallet(page, { keypair, address });
  return page;
}

async function connectWallet(page, address) {
  const connected = page.locator("header").getByText(address.slice(0, 4), { exact: false });
  // The app reconnects a previously chosen wallet on its own.
  if (
    await connected.waitFor({ timeout: 3_000 }).then(
      () => true,
      () => false,
    )
  )
    return;
  await page.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("button", { name: "Midpoint Test Wallet" }).click();
  await page.locator("header").getByText(address.slice(0, 4), { exact: false }).waitFor({ timeout: 20_000 });
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
}

async function createDeal(page, { allowBuyer }) {
  await page.goto(`${APP}/new`);
  await connectWallet(page, sellerAddress);
  await page.fill("#mint", MINT);
  await page.getByRole("button", { name: "Check token" }).click();
  await page.getByRole("heading", { name: "Your terms" }).waitFor({ timeout: 60_000 });
  await page.fill("#amount", AMOUNT);
  if (allowBuyer) await page.fill("#buyer", buyerAddress);
  const create = page.getByRole("button", {
    name: "Escrow tokens and create deal",
  });
  await create.waitFor();
  await page.waitForFunction(
    () => {
      const b = [...document.querySelectorAll("button")].find((x) => x.textContent === "Escrow tokens and create deal");
      return b && !b.disabled;
    },
    null,
    { timeout: 30_000 },
  );
  await shot(page, allowBuyer ? "1-seller-terms" : "4-second-deal-terms");
  await create.click();
  await page.getByRole("heading", { name: "Deal created" }).waitFor({ timeout: 60_000 });
  const link = await page.locator("main span.font-mono").first().textContent();
  if (!link?.includes("/d/")) throw new Error(`no deal link on the share panel: ${link}`);
  return link.trim();
}

const sellerPage = await session(seller, sellerAddress);
const buyerPage = await session(buyer, buyerAddress);

const sellerTokensBefore = await balance(sellerAddress, MINT);
const buyerTokensBefore = await balance(buyerAddress, MINT);

// 1. Seller creates a deal reserved for the buyer.
const link = await createDeal(sellerPage, { allowBuyer: true });
const dealAddress = link.split("/d/")[1];
await shot(sellerPage, "2-share-panel");
console.log(`created ${dealAddress}`);

// 2. Buyer takes it.
await buyerPage.goto(link.replace(/^https?:\/\/[^/]+/, APP));
await connectWallet(buyerPage, buyerAddress);
await buyerPage.getByRole("button", { name: "Take deal" }).waitFor({ timeout: 30_000 });
await buyerPage.waitForFunction(
  () => {
    const b = [...document.querySelectorAll("button")].find((x) => x.textContent === "Take deal");
    return b && !b.disabled;
  },
  null,
  { timeout: 30_000 },
);
await shot(buyerPage, "3-buyer-before-take");
const sellerUsdcBefore = await balance(sellerAddress, process.env.USDC_MINT ?? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
await buyerPage.getByRole("button", { name: "Take deal" }).click();
await buyerPage.getByText("Settled", { exact: true }).waitFor({ timeout: 90_000 });
await shot(buyerPage, "3-buyer-settled");
console.log("settled in the browser");

// 3. A second deal, cancelled by the seller.
const link2 = await createDeal(sellerPage, { allowBuyer: false });
await sellerPage.goto(link2.replace(/^https?:\/\/[^/]+/, APP));
await sellerPage.getByRole("button", { name: "Cancel deal and return tokens" }).click();
await sellerPage.getByText("Cancelled", { exact: true }).waitFor({ timeout: 60_000 });
await shot(sellerPage, "5-cancelled");
console.log("cancelled in the browser");

// 4. Check the chain directly.
const usdc = process.env.USDC_MINT ?? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const amountBase = BigInt(AMOUNT) * 10n ** 6n;
const buyerTokensAfter = await balance(buyerAddress, MINT);
const sellerTokensAfter = await balance(sellerAddress, MINT);
const sellerUsdcAfter = await balance(sellerAddress, usdc);
const problems = [];
if (buyerTokensAfter - buyerTokensBefore !== amountBase)
  problems.push(`buyer received ${buyerTokensAfter - buyerTokensBefore}, expected ${amountBase}`);
if (sellerTokensBefore - sellerTokensAfter !== amountBase)
  problems.push(
    `seller's tokens fell by ${sellerTokensBefore - sellerTokensAfter}, expected ${amountBase} (the cancelled deal returns its tokens)`,
  );
if (sellerUsdcAfter <= sellerUsdcBefore) problems.push("seller received no USDC");
const dealInfo = await connection.getAccountInfo(new PublicKey(dealAddress), "confirmed");
if (!dealInfo) problems.push("deal account missing after settlement");
if (errors.length) problems.push(...errors);

await browser.close();
if (problems.length) {
  console.error(`FAILED:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(
  `OK: buyer +${buyerTokensAfter - buyerTokensBefore} token base units, seller +${sellerUsdcAfter - sellerUsdcBefore} USDC base units, second deal cancelled`,
);
