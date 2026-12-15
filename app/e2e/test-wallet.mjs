/**
 * A Wallet Standard wallet for browser tests. The page gets only the public
 * key; every signature is made in Node by `signWith`, so no secret key ever
 * enters the browser. Supports legacy and v0 transactions.
 */
import { readFileSync } from "node:fs";

import { ed25519 } from "@noble/curves/ed25519.js";

/** Solana CLI keypair file -> { seed, publicKey }. */
export function loadKeypair(path) {
  const bytes = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")));
  if (bytes.length !== 64) throw new Error(`${path} is not a 64-byte Solana keypair`);
  const seed = bytes.slice(0, 32);
  const publicKey = ed25519.getPublicKey(seed);
  if (!publicKey.every((b, i) => b === bytes[32 + i])) throw new Error(`${path}: public key does not match its seed`);
  return { seed, publicKey };
}

/** Installs the wallet into a Playwright page (before any app script runs). */
export async function installTestWallet(page, { keypair, address, name = "Midpoint Test Wallet" }) {
  await page.exposeFunction("__midpointTestSign", (messageB64) => {
    const signature = ed25519.sign(Buffer.from(messageB64, "base64"), keypair.seed);
    return Buffer.from(signature).toString("base64");
  });
  await page.addInitScript(inPage, {
    address,
    publicKey: Array.from(keypair.publicKey),
    name,
  });
}

// Runs in the browser. Self-contained: no closures over Node values.
function inPage({ address, publicKey, name }) {
  const CHAINS = ["solana:devnet", "solana:mainnet", "solana:localnet"];
  const pk = new Uint8Array(publicKey);
  const account = Object.freeze({
    address,
    publicKey: pk,
    chains: CHAINS,
    features: ["solana:signTransaction"],
  });
  let accounts = [];
  const listeners = new Set();
  const emit = () => listeners.forEach((l) => l({ accounts }));

  const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const shortvec = (bytes, at) => {
    let len = 0;
    let size = 0;
    for (;;) {
      const b = bytes[at + size];
      len |= (b & 0x7f) << (7 * size);
      size++;
      if ((b & 0x80) === 0) return [len, size];
    }
  };

  async function signTransaction(tx) {
    const [sigCount, sigLen] = shortvec(tx, 0);
    const msgStart = sigLen + 64 * sigCount;
    const message = tx.slice(msgStart);
    const header = message[0] & 0x80 ? 1 : 0; // v0 messages start with a version byte
    const required = message[header];
    const [, keysLen] = shortvec(message, header + 3);
    const keysStart = header + 3 + keysLen;
    let index = -1;
    for (let i = 0; i < required; i++) {
      const key = message.subarray(keysStart + 32 * i, keysStart + 32 * (i + 1));
      if (key.every((b, j) => b === pk[j])) index = i;
    }
    if (index < 0) throw new Error("test wallet is not a signer of this transaction");
    const signature = unb64(await window.__midpointTestSign(b64(message)));
    const out = tx.slice();
    out.set(signature, sigLen + 64 * index);
    return out;
  }

  const icon =
    "data:image/svg+xml;base64," +
    btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="#3b6fe0"/></svg>');

  const wallet = {
    version: "1.0.0",
    name,
    icon,
    chains: CHAINS,
    get accounts() {
      return accounts;
    },
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          accounts = [account];
          emit();
          return { accounts };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          accounts = [];
          emit();
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (event, listener) => {
          if (event !== "change") return () => {};
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async (...inputs) =>
          Promise.all(
            inputs.map(async ({ transaction }) => ({
              signedTransaction: await signTransaction(transaction),
            })),
          ),
      },
    },
  };

  const register = ({ register: r }) => r(wallet);
  window.addEventListener("wallet-standard:app-ready", (e) => register(e.detail));
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
}

/**
 * Fills an input and waits until the value survives a re-render. A form can
 * remount once the wallet connects or the page finishes hydrating, which
 * silently drops a value typed a moment earlier.
 */
export async function fillStable(page, selector, value, { timeout = 30_000 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    await page.fill(selector, value);
    await page.waitForTimeout(750);
    if ((await page.inputValue(selector).catch(() => "")) === value) return;
    if (Date.now() > deadline) throw new Error(`${selector} kept losing its value`);
  }
}
