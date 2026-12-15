// Screenshots for the demo video: every page of the live app at 1600x1000, 2x,
// plus one demo event (a deal created and settled, a buy request placed and filled).
//
//   APP_URL=... RPC_URL=... SELLER_KEYPAIR=... BUYER_KEYPAIR=... TOKEN_MINT=... OUT=<dir> node app/e2e/video-shots.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PublicKey } from "@solana/web3.js";
import { chromium } from "playwright";

import { installTestWallet, loadKeypair } from "./test-wallet.mjs";

const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`${name} is required`);
  return v;
};
const APP = env("APP_URL").replace(/\/$/, "");
const MINT = env("TOKEN_MINT");
const OUT = env("OUT");
const seller = loadKeypair(env("SELLER_KEYPAIR"));
const buyer = loadKeypair(env("BUYER_KEYPAIR"));
const sellerAddress = new PublicKey(seller.publicKey).toBase58();
const buyerAddress = new PublicKey(buyer.publicKey).toBase58();
mkdirSync(OUT, { recursive: true });
const meta = {};

const browser = await chromium.launch();

async function session(keypair, address) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  await installTestWallet(page, { keypair, address });
  return page;
}

async function connectWallet(page, address) {
  const connected = page.locator("header").getByText(address.slice(0, 4), { exact: false });
  if (await connected.waitFor({ timeout: 3_000 }).then(() => true, () => false)) return;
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
    { timeout: 60_000 },
  );

async function settle(page) {
  // Let entrance animations and late fonts finish.
  await page.waitForTimeout(1800);
}

async function shot(page, name, { full = true } = {}) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await settle(page);
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: full });
  console.log(`wrote ${name}.png`);
}

async function card(page, text, name) {
  const el = page
    .getByText(text, { exact: true })
    .first()
    .locator("xpath=ancestor::*[contains(@class, 'rounded') and contains(@class, 'border')][1]");
  await el.scrollIntoViewIfNeeded();
  await settle(page);
  await el.screenshot({ path: join(OUT, `${name}.png`) });
  console.log(`wrote ${name}.png`);
}

const sellerPage = await session(seller, sellerAddress);
const buyerPage = await session(buyer, buyerAddress);

// Site pages.
await sellerPage.goto(`${APP}/`);
await shot(sellerPage, "01-landing-top", { full: false });
await shot(sellerPage, "01-landing-full");
await sellerPage.goto(`${APP}/replay`);
await sellerPage.getByText("Would sign at $").first().waitFor({ timeout: 60_000 });
await shot(sellerPage, "02-pump-test");

// App: overview with the seller connected.
await sellerPage.goto(`${APP}/app`);
await connectWallet(sellerPage, sellerAddress);
await shot(sellerPage, "03-overview");

// Sell: price check and terms.
await sellerPage.goto(`${APP}/app/sell`);
await connectWallet(sellerPage, sellerAddress);
await shot(sellerPage, "04-sell-empty", { full: false });
await sellerPage.fill("#mint", MINT);
await sellerPage.getByRole("button", { name: "Check token" }).click();
await sellerPage.getByRole("heading", { name: "Your terms" }).waitFor({ timeout: 60_000 });
await sellerPage.fill("#amount", "300000");
await sellerPage.fill("#buyer", buyerAddress);
await enabled(sellerPage, "Escrow tokens and create deal");
await shot(sellerPage, "05-sell-terms");
await card(sellerPage, "Price check preview", "05b-price-check-card");
await sellerPage.getByRole("button", { name: "Escrow tokens and create deal" }).click();
await sellerPage.getByRole("heading", { name: "Deal created" }).waitFor({ timeout: 90_000 });
const link = (await sellerPage.locator("main span.font-mono").first().textContent())?.trim() ?? "";
if (!link.includes("/d/")) throw new Error(`no deal link: ${link}`);
meta.deal = link.split("/d/")[1];
await shot(sellerPage, "06-deal-created");

// Buyer: the deal before and after the take.
await buyerPage.goto(link.replace(/^https?:\/\/[^/]+/, APP));
await connectWallet(buyerPage, buyerAddress);
await enabled(buyerPage, "Take deal");
await shot(buyerPage, "07-buyer-deal");
await buyerPage.getByRole("button", { name: "Take deal" }).click();
await buyerPage.getByText("Settled", { exact: true }).first().waitFor({ timeout: 120_000 });
await buyerPage.getByRole("status").filter({ hasText: /checks? .*passed/i }).waitFor({ timeout: 90_000 });
await shot(buyerPage, "08-buyer-settled");
await card(buyerPage, "Verify it yourself", "08b-verification-card");

// Lists.
await buyerPage.goto(`${APP}/app/market`);
await buyerPage.waitForTimeout(4000);
await shot(buyerPage, "09-open-deals");
await buyerPage.goto(`${APP}/app/deals`);
await connectWallet(buyerPage, buyerAddress);
await buyerPage.waitForTimeout(5000);
await shot(buyerPage, "10-my-deals");

// Buy request: placed by the buyer, filled by the seller.
await buyerPage.goto(`${APP}/app/buy`);
await connectWallet(buyerPage, buyerAddress);
await buyerPage.fill("#mint", MINT);
await buyerPage.getByRole("button", { name: "Check token" }).click();
await buyerPage.getByRole("heading", { name: "Your terms" }).waitFor({ timeout: 60_000 });
await buyerPage.fill("#amount", "150000");
await enabled(buyerPage, "Escrow USDC and place request");
await shot(buyerPage, "11-buy-terms");
await buyerPage.getByRole("button", { name: "Escrow USDC and place request" }).click();
await buyerPage.getByRole("heading", { name: "Request placed" }).waitFor({ timeout: 90_000 });
const bidLink = (await buyerPage.getByTestId("bid-link").textContent())?.trim() ?? "";
meta.bid = bidLink.split("/b/")[1];
await shot(buyerPage, "12-request-placed");
await sellerPage.goto(`${APP}/app/requests`);
await sellerPage.waitForTimeout(12_000);
await sellerPage.reload();
await sellerPage.waitForTimeout(5000);
await shot(sellerPage, "13-buy-requests");
await sellerPage.goto(bidLink.replace(/^https?:\/\/[^/]+/, APP));
await connectWallet(sellerPage, sellerAddress);
await enabled(sellerPage, "Sell into this request");
await shot(sellerPage, "14-bid-before-fill");
await sellerPage.getByRole("button", { name: "Sell into this request" }).click();
await sellerPage.getByText("Filled", { exact: true }).first().waitFor({ timeout: 120_000 });
await sellerPage.waitForTimeout(8000);
await shot(sellerPage, "15-bid-filled");

// Price check page.
await sellerPage.goto(`${APP}/app/price-check`);
await sellerPage.fill("input", MINT);
await sellerPage.getByRole("button", { name: "Run checks" }).click();
await sellerPage.waitForTimeout(12_000);
await shot(sellerPage, "16-price-check");

writeFileSync(join(OUT, "meta.json"), JSON.stringify(meta, null, 2));
await browser.close();
console.log("done", meta);
