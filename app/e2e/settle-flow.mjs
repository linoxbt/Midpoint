/**
 * Browser end to end: a seller creates a deal on /app/sell, a buyer takes it on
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
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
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
  await page.getByRole("menuitem", { name: "Midpoint Test Wallet" }).click();
  await page.locator("header").getByText(address.slice(0, 4), { exact: false }).waitFor({ timeout: 20_000 });
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
}

async function createDeal(page, { allowBuyer }) {
  await page.goto(`${APP}/app/sell`);
  await connectWallet(page, sellerAddress);
  await fillStable(page, "#mint", MINT);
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

/** Drives the Actions API like a Blink client would; returns problems found. */
async function takeViaBlink(deal) {
  const problems = [];
  const api = `${APP}/api/actions/deal/${deal}`;
  const expect = (cond, what) => {
    if (!cond) problems.push(`blink: ${what}`);
  };

  const rules = await (await fetch(`${APP}/actions.json`)).json();
  // Same host: a relative apiPath. Split hosting (pages and API apart): an absolute https URL to the API.
  const apiPath = rules.rules?.[0]?.apiPath ?? "";
  expect(
    rules.rules?.[0]?.pathPattern === "/d/*" && /^(https:\/\/[^/]+)?\/api\/actions\/deal\/\*$/.test(apiPath),
    "actions.json maps /d/*",
  );

  // The preflight goes through curl, not Node's fetch: behind some outbound proxies
  // Node's bodiless OPTIONS gets a 502 from the proxy itself (no host headers),
  // while the same request from curl or a browser reaches the app and gets 204.
  const pre = execFileSync(
    "curl",
    [
      "-s",
      "-o",
      "/dev/null",
      "-D",
      "-",
      "-X",
      "OPTIONS",
      "-H",
      "Origin: https://dial.to",
      "-H",
      "Access-Control-Request-Method: POST",
      api,
    ],
    { encoding: "utf8" },
  );
  const preStatus = pre.match(/^HTTP\/\S+ (\d{3})(?![\s\S]*^HTTP\/)/m)?.[1];
  expect(preStatus === "204" && /^access-control-allow-origin: \*\s*$/im.test(pre), `OPTIONS gave ${preStatus}`);

  const get = await fetch(api);
  const meta = await get.json();
  expect(get.status === 200, `GET gave ${get.status}`);
  expect(get.headers.get("access-control-allow-origin") === "*", "GET lacks CORS");
  expect(get.headers.get("x-action-version") === "2.4", "GET lacks X-Action-Version");
  expect(get.headers.get("x-blockchain-ids")?.startsWith("solana:"), "GET lacks X-Blockchain-Ids");
  expect(!meta.disabled && meta.links?.actions?.[0]?.href?.includes("{maxPayment}"), "GET has no take action with a maxPayment parameter");
  const icon = await fetch(meta.icon.replace(/^https?:\/\/[^/]+/, APP));
  expect(icon.status === 200 && icon.headers.get("content-type") === "image/png", "icon is not served");

  const bad = await fetch(`${api}?maxPayment=1`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  expect(bad.status === 400 && typeof (await bad.json()).message === "string", "POST without an account is not a 400 ActionError");

  const href = meta.links.actions[0].href.replace("{maxPayment}", "1000").replace(/^https?:\/\/[^/]+/, APP);
  const post = await fetch(href, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ account: buyerAddress }),
  });
  const res = await post.json();
  if (post.status !== 200) {
    problems.push(`blink: POST gave ${post.status}: ${res.message}`);
    return problems;
  }
  console.log(`blink says: ${res.message}`);
  const tx = Transaction.from(Buffer.from(res.transaction, "base64"));
  expect(tx.feePayer?.toBase58() === buyerAddress, "fee payer is not the buyer");
  const programs = tx.instructions.map((ix) => ix.programId.toBase58());
  expect(programs.at(-2) === "Ed25519SigVerify111111111111111111111111111", "Ed25519 verify is not immediately before take");
  tx.partialSign(Keypair.fromSecretKey(Uint8Array.from([...buyer.seed, ...buyer.publicKey])));
  const sig = await connection.sendRawTransaction(tx.serialize());
  await connection.confirmTransaction(
    { signature: sig, blockhash: tx.recentBlockhash, lastValidBlockHeight: (await connection.getLatestBlockhash()).lastValidBlockHeight },
    "confirmed",
  );
  const after = await (await fetch(api)).json();
  expect(after.disabled === true && /already been taken/.test(after.error?.message ?? ""), "GET after settlement is not disabled");
  return problems;
}

// 0. The Pump Test replay: run 1 would sign, run 2 is refused, and the route agrees.
{
  const page = await browser.newPage();
  await page.goto(`${APP}/replay`);
  await page.getByText("HISTORICAL REPLAY:", { exact: false }).first().waitFor({ timeout: 60_000 });
  const would = await page.getByText(/^Would sign at \$/).textContent();
  const refused = await page.getByText(/^Refused: /).textContent();
  console.log(`replay page: "${would}" / "${refused}"`);
  const mint = "NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump";
  const pool = "A6KHMiFzn9AM7VKBtVP4fZNY9bCo2jP63R9dphaW1vrq";
  const res = await fetch(`${APP}/api/replay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mint, pool, asOf: 1796976780 }),
  });
  const body = await res.json();
  if (res.status !== 200 || body.guardReport.decision !== "rejected" || body.guardReport.reason !== "guard2_excluded_share") {
    throw new Error(`replay route: ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  await shot(page, "0-replay");
  await page.close();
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
await buyerPage.getByText("Settled", { exact: true }).first().waitFor({ timeout: 90_000 });
console.log("settled in the browser");

// 2b. The verification page: every check runs in the browser against the RPC node.
const verdict = buyerPage.getByRole("status").filter({ hasText: /checks? .*(passed|failed)/i });
await verdict.waitFor({ timeout: 60_000 });
const verdictText = (await verdict.textContent())?.trim() ?? "";
await shot(buyerPage, "3-buyer-settled-verified");
console.log(`verification: ${verdictText}`);
// Check 7 re-hashes the logged CoinGecko responses and re-runs the guards on them.
const verifyProblem = verdictText === "All eight checks passed." ? null : `verification page says: ${verdictText}`;

// 3. A second deal, cancelled by the seller.
const link2 = await createDeal(sellerPage, { allowBuyer: false });
await sellerPage.goto(link2.replace(/^https?:\/\/[^/]+/, APP));
await sellerPage.getByRole("button", { name: "Cancel deal and return tokens" }).click();
await sellerPage.getByText("Cancelled", { exact: true }).waitFor({ timeout: 60_000 });
await shot(sellerPage, "5-cancelled");
console.log("cancelled in the browser");

// 3b. A third deal, open to anyone, taken through the Blink (Solana Actions) API
//     instead of the page: the transaction the endpoint returns is signed here.
const link3 = await createDeal(sellerPage, { allowBuyer: false });
const deal3 = link3.split("/d/")[1];
const blinkProblems = await takeViaBlink(deal3);
console.log(blinkProblems.length ? `blink: ${blinkProblems.length} problem(s)` : "taken through the Blink");

// 4. Check the chain directly.
const usdc = process.env.USDC_MINT ?? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const amountBase = BigInt(AMOUNT) * 10n ** 6n * 2n; // the page take and the Blink take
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
if (verifyProblem) problems.push(verifyProblem);
problems.push(...blinkProblems);
if (errors.length) problems.push(...errors);

await browser.close();
if (problems.length) {
  console.error(`FAILED:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(
  `OK: buyer +${buyerTokensAfter - buyerTokensBefore} token base units, seller +${sellerUsdcAfter - sellerUsdcBefore} USDC base units, second deal cancelled`,
);
