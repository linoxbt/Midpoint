/**
 * Browser end to end for buy requests: a buyer escrows USDC on /app/buy, a
 * seller fills it on /b/[bid], and a second request is cancelled by its buyer.
 * The new pages are visited too (Buy requests, My deals). Every transaction is
 * signed by the Wallet Standard test wallet and sent by the app itself; the
 * chain is then checked directly, not through the app.
 *
 *   APP_URL=http://localhost:3000 RPC_URL=<rpc the app's browser uses> \
 *   SELLER_KEYPAIR=<file> BUYER_KEYPAIR=<file> TOKEN_MINT=<mint> \
 *   [AMOUNT=100000] [USDC_MINT=<mint>] [SHOTS=<dir>] node e2e/bid-flow.mjs
 *
 * The seller must hold the token (6 decimals) and SOL; the buyer must hold
 * USDC and SOL.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { Connection, PublicKey } from "@solana/web3.js";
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
const AMOUNT = env("AMOUNT", "100000");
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

async function listed(page, address) {
  const row = page.locator(`a[href="/b/${address}"]`);
  for (let i = 0; i < 6; i++) {
    if (
      await row.waitFor({ timeout: 8_000 }).then(
        () => true,
        () => false,
      )
    )
      return;
    await page.getByRole("button", { name: "Refresh" }).click();
  }
  throw new Error(`${address} never appeared on ${page.url()}`);
}

async function placeRequest(page, { namedSeller }) {
  await page.goto(`${APP}/app/buy`);
  await connectWallet(page, buyerAddress);
  await fillStable(page, "#mint", MINT);
  await page.getByRole("button", { name: "Check token" }).click();
  await page.getByRole("heading", { name: "Your terms" }).waitFor({ timeout: 60_000 });
  await page.fill("#amount", AMOUNT);
  if (namedSeller) await page.fill("#seller", sellerAddress);
  await enabled(page, "Escrow USDC and place request");
  const escrow = (await page.inputValue("#max")).replaceAll(",", "");
  await shot(page, namedSeller ? "b1-buyer-terms" : "b4-second-request");
  await page.getByRole("button", { name: "Escrow USDC and place request" }).click();
  await page.getByRole("heading", { name: "Request placed" }).waitFor({ timeout: 60_000 });
  const link = (await page.getByTestId("bid-link").textContent())?.trim() ?? "";
  if (!link.includes("/b/")) throw new Error(`no request link on the share panel: ${link}`);
  const [whole, frac = ""] = escrow.split(".");
  return { link, escrow: BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0").slice(0, 6)) };
}

const sellerPage = await session(seller, sellerAddress);
const buyerPage = await session(buyer, buyerAddress);
const amountBase = BigInt(AMOUNT) * 10n ** 6n;

const before = {
  sellerTokens: await balance(sellerAddress, MINT),
  buyerTokens: await balance(buyerAddress, MINT),
  sellerUsdc: await balance(sellerAddress, USDC),
  buyerUsdc: await balance(buyerAddress, USDC),
};

// 1. The buyer escrows USDC for a request only the seller can fill.
const first = await placeRequest(buyerPage, { namedSeller: true });
const bidAddress = first.link.split("/b/")[1];
await shot(buyerPage, "b2-share-panel");
console.log(`placed ${bidAddress}, escrowed ${first.escrow}`);
const buyerUsdcEscrowed = await balance(buyerAddress, USDC);
const problems = [];
if (before.buyerUsdc - buyerUsdcEscrowed !== first.escrow)
  problems.push(`buyer's USDC fell by ${before.buyerUsdc - buyerUsdcEscrowed} on escrow, expected ${first.escrow}`);

// 2. A request with a named seller stays off the public list and shows in that
//    seller's My deals (Selling tab) instead.
await sellerPage.goto(`${APP}/app/deals`);
await connectWallet(sellerPage, sellerAddress);
await listed(sellerPage, bidAddress);
await shot(sellerPage, "b3-my-deals");

// 3. The seller fills it.
await sellerPage.goto(`${APP}/b/${bidAddress}`);
await connectWallet(sellerPage, sellerAddress);
await enabled(sellerPage, "Sell into this request");
await shot(sellerPage, "b5-seller-before-fill");
await sellerPage.getByRole("button", { name: "Sell into this request" }).click();
await sellerPage.getByText("Filled", { exact: true }).first().waitFor({ timeout: 90_000 });
await shot(sellerPage, "b6-filled");
console.log("filled in the browser");

const afterFill = {
  sellerTokens: await balance(sellerAddress, MINT),
  buyerTokens: await balance(buyerAddress, MINT),
  sellerUsdc: await balance(sellerAddress, USDC),
  buyerUsdc: await balance(buyerAddress, USDC),
};
const paid = afterFill.sellerUsdc - before.sellerUsdc;
const refund = afterFill.buyerUsdc - buyerUsdcEscrowed;
if (afterFill.buyerTokens - before.buyerTokens !== amountBase)
  problems.push(`buyer received ${afterFill.buyerTokens - before.buyerTokens} tokens`);
if (before.sellerTokens - afterFill.sellerTokens !== amountBase)
  problems.push(`seller delivered ${before.sellerTokens - afterFill.sellerTokens} tokens`);
if (paid <= 0n) problems.push("seller received no USDC");
if (paid + refund !== first.escrow) problems.push(`payment ${paid} + refund ${refund} != escrow ${first.escrow}`);
if (await connection.getAccountInfo(new PublicKey(bidAddress), "confirmed").then((a) => !a))
  problems.push("bid account missing after the fill");
console.log(`seller paid ${paid}, buyer refunded ${refund}`);

// 4. A second request, open to any seller: listed publicly, then cancelled by the buyer.
const second = await placeRequest(buyerPage, { namedSeller: false });
const secondAddress = second.link.split("/b/")[1];
// The server caches the chain's list for a few seconds, so reload until it shows.
await sellerPage.goto(`${APP}/app/requests`);
await listed(sellerPage, secondAddress);
await shot(sellerPage, "b4b-buy-requests");
if ((await sellerPage.locator(`a[href="/b/${bidAddress}"]`).count()) !== 0) problems.push("a filled request is still listed");
await buyerPage.goto(second.link.replace(/^https?:\/\/[^/]+/, APP));
await connectWallet(buyerPage, buyerAddress);
await buyerPage.getByRole("button", { name: "Cancel request and return USDC" }).click();
await buyerPage.getByText("Cancelled", { exact: true }).first().waitFor({ timeout: 60_000 });
await shot(buyerPage, "b7-cancelled");
console.log("cancelled in the browser");
const buyerUsdcEnd = await balance(buyerAddress, USDC);
if (buyerUsdcEnd !== afterFill.buyerUsdc) problems.push(`cancel left the buyer with ${buyerUsdcEnd}, expected ${afterFill.buyerUsdc}`);

problems.push(...errors);
await browser.close();
if (problems.length) {
  console.error(`FAILED:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(
  `OK: buyer +${amountBase} token base units, seller +${paid} USDC base units, refund ${refund}, second request cancelled in full`,
);
