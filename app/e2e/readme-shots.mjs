// README screenshots: the seller's price-check preview, the buyer's take panel,
// the verification checklist after settlement, and the Pump Test replay.
// Creates and settles one deal on whatever cluster APP_URL is wired to.
//
//   APP_URL=... RPC_URL=... SELLER_KEYPAIR=... BUYER_KEYPAIR=... TOKEN_MINT=... \
//   OUT=docs/screenshots [AMOUNT=250000] node app/e2e/readme-shots.mjs
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { PublicKey } from "@solana/web3.js";
import { chromium } from "playwright";

import { fillStable, installTestWallet, loadKeypair } from "./test-wallet.mjs";

const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`${name} is required`);
  return v;
};

const APP = env("APP_URL", "http://localhost:3000").replace(/\/$/, "");
const MINT = env("TOKEN_MINT");
const AMOUNT = env("AMOUNT", "250000");
const OUT = env("OUT");
const seller = loadKeypair(env("SELLER_KEYPAIR"));
const buyer = loadKeypair(env("BUYER_KEYPAIR"));
const sellerAddress = new PublicKey(seller.publicKey).toBase58();
const buyerAddress = new PublicKey(buyer.publicKey).toBase58();

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});

async function session(keypair, address) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  await installTestWallet(page, { keypair, address });
  // Hide the Next.js development badge if this runs against `next dev`.
  await page.addInitScript(() => {
    const style = document.createElement("style");
    style.textContent = "nextjs-portal { display: none !important; }";
    document.addEventListener("DOMContentLoaded", () => document.head.append(style));
  });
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
  await connected.waitFor({ timeout: 20_000 });
}

const enabled = (page, label) =>
  page.waitForFunction(
    (text) => {
      const b = [...document.querySelectorAll("button")].find((x) => x.textContent === text);
      return b && !b.disabled;
    },
    label,
    { timeout: 30_000 },
  );

/** Screenshot of the rounded, bordered card whose heading is the given text. */
async function card(page, text, name) {
  const el = page
    .getByText(text, { exact: true })
    .first()
    .locator("xpath=ancestor::*[contains(@class, 'rounded') and contains(@class, 'border')][1]");
  await el.scrollIntoViewIfNeeded();
  // The sticky header would otherwise sit over the card's top edge.
  const hide = await page.addStyleTag({ content: "header.sticky { visibility: hidden !important; }" });
  await el.screenshot({ path: join(OUT, `${name}.png`) });
  await hide.evaluate((node) => node.remove());
  console.log(`wrote ${name}.png`);
}

async function viewport(page, name, { fullPage = false } = {}) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage });
  console.log(`wrote ${name}.png`);
}

// 1. Seller: the price-check preview (CoinGecko pools, the four guards).
const sellerPage = await session(seller, sellerAddress);
await sellerPage.goto(`${APP}/app/sell`);
await connectWallet(sellerPage, sellerAddress);
await sellerPage.fill("#mint", MINT);
await sellerPage.getByRole("button", { name: "Check token" }).click();
await sellerPage.getByRole("heading", { name: "Your terms" }).waitFor({ timeout: 60_000 });
await sellerPage.fill("#amount", AMOUNT);
await sellerPage.fill("#buyer", buyerAddress);
await enabled(sellerPage, "Escrow tokens and create deal");
await card(sellerPage, "Price check preview", "1-seller-price-check");
await sellerPage.getByRole("button", { name: "Escrow tokens and create deal" }).click();
await sellerPage.getByRole("heading", { name: "Deal created" }).waitFor({ timeout: 60_000 });
const link = (await sellerPage.locator("main span.font-mono").first().textContent())?.trim() ?? "";
if (!link.includes("/d/")) throw new Error(`no deal link: ${link}`);

// 2. Buyer: the whole deal page, both limits and the take button.
const buyerPage = await session(buyer, buyerAddress);
await buyerPage.goto(link.replace(/^https?:\/\/[^/]+/, APP));
await connectWallet(buyerPage, buyerAddress);
await enabled(buyerPage, "Take deal");
await viewport(buyerPage, "2-buyer-take", { fullPage: true });

// 3. After settlement: the in-browser verification checklist.
await buyerPage.getByRole("button", { name: "Take deal" }).click();
await buyerPage.getByText("Settled", { exact: true }).first().waitFor({ timeout: 90_000 });
await buyerPage
  .getByRole("status")
  .filter({ hasText: /checks? .*passed/i })
  .waitFor({ timeout: 60_000 });
await card(buyerPage, "Verify it yourself", "3-verification");

// 4. The Pump Test replay.
await buyerPage.goto(`${APP}/replay`);
await buyerPage.getByText("Would sign at $").first().waitFor({ timeout: 30_000 });
await viewport(buyerPage, "4-pump-test-replay");

await browser.close();
