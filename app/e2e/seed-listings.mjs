/**
 * Puts public listings on a deployment so visitors have something to take:
 * open deals (seller escrows tokens) and open buy requests (buyer escrows
 * USDC), each open for HOURS. Every transaction goes through the real forms,
 * signed by the Wallet Standard test wallet.
 *
 *   APP_URL=<app> SELLER_KEYPAIR=<file> BUYER_KEYPAIR=<file> TOKEN_MINT=<mint> \
 *   [DEALS=2] [DEAL_AMOUNT=500000] [REQUESTS=3] [REQUEST_AMOUNT=1000] [HOURS=168] \
 *   node e2e/seed-listings.mjs
 */
import { PublicKey } from "@solana/web3.js";
import { chromium } from "playwright";

import { fillStable, installTestWallet, loadKeypair } from "./test-wallet.mjs";

const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`${name} is required`);
  return v;
};

const APP = env("APP_URL").replace(/\/$/, "");
const MINT = env("TOKEN_MINT");
const HOURS = env("HOURS", "168");
const DEALS = Number(env("DEALS", "2"));
const REQUESTS = Number(env("REQUESTS", "3"));
const seller = loadKeypair(env("SELLER_KEYPAIR"));
const buyer = loadKeypair(env("BUYER_KEYPAIR"));

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});

async function session(keypair) {
  const address = new PublicKey(keypair.publicKey).toBase58();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await installTestWallet(page, { keypair, address });
  return { page, address };
}

async function connect(page, address) {
  const shown = page.locator("header").getByText(address.slice(0, 4), { exact: false });
  if (
    await shown.waitFor({ timeout: 3_000 }).then(
      () => true,
      () => false,
    )
  )
    return;
  await page.locator("header").getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("menuitem", { name: "Midpoint Test Wallet" }).click();
  await shown.waitFor({ timeout: 20_000 });
}

async function place({ page, address }, path, amount, submit, done, linkId) {
  await page.goto(`${APP}${path}`);
  await connect(page, address);
  await fillStable(page, "#mint", MINT);
  await page.getByRole("button", { name: "Check token" }).click();
  await page.getByRole("heading", { name: "Your terms" }).waitFor({ timeout: 60_000 });
  await page.fill("#amount", amount);
  await page.fill("#hours", HOURS);
  const button = page.getByRole("button", { name: submit });
  for (let i = 0; i < 60 && !(await button.isEnabled()); i++) await page.waitForTimeout(500);
  await button.click();
  await page.getByRole("heading", { name: done }).waitFor({ timeout: 90_000 });
  const link = linkId ? page.getByTestId(linkId) : page.locator("main span.font-mono").first();
  return (await link.textContent())?.trim();
}

const sellerSession = await session(seller);
const buyerSession = await session(buyer);
for (let i = 0; i < DEALS; i++)
  console.log(
    "deal",
    await place(sellerSession, "/app/sell", env("DEAL_AMOUNT", "500000"), "Escrow tokens and create deal", "Deal created", null),
  );
for (let i = 0; i < REQUESTS; i++)
  console.log(
    "request",
    await place(buyerSession, "/app/buy", env("REQUEST_AMOUNT", "1000"), "Escrow USDC and place request", "Request placed", "bid-link"),
  );
await browser.close();
