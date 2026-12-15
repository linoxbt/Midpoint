/**
 * Fixture mode serves the recorded BONK responses byte for byte: the texts in
 * src/fixture-market-data.ts must equal fixtures/bonk-market/*.json, so the
 * devnet signer evaluates exactly what scripts/guard_oracle.py checks. (Going
 * through a JSON import would round most of the recorded decimals to doubles.)
 *
 * After re-recording, regenerate the module with
 *   WRITE_FIXTURE_DATA=1 pnpm --filter @midpoint/core exec vitest run test/fixture-market.test.ts
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { evaluateLive } from "../src/evaluate";
import { RECORDED_CANDLES, RECORDED_TOKEN } from "../src/fixture-market-data";
import {
  FIXTURE_MARKET,
  FIXTURE_NOTICE,
  FIXTURE_RECORDING,
  fixtureCoinGecko,
  fixtureNotice,
  fixtureOriginal,
} from "../src/fixture-market";
import { sha256Hex } from "../src/http";
import { mintCheckFor } from "./builders";

const DIR = fileURLToPath(new URL("../fixtures/bonk-market/", import.meta.url));
const MODULE = fileURLToPath(new URL("../src/fixture-market-data.ts", import.meta.url));
const read = (name: string) => readFileSync(`${DIR}${name}`, "utf8");
const candleFiles = readdirSync(DIR)
  .filter((f) => /^ohlcv-.+\.json$/.test(f))
  .sort();

function generate(): string {
  const lines = [
    "// GENERATED from fixtures/bonk-market/*.json by test/fixture-market.test.ts (WRITE_FIXTURE_DATA=1). Do not edit.",
    "// The exact response texts: passing them through JSON.parse would round their numbers to doubles.",
    "export const RECORDED_TOKEN: string =",
    `  ${JSON.stringify(read("token.json"))};`,
    "",
    "export const RECORDED_CANDLES: Readonly<Record<string, string>> = {",
    ...candleFiles.flatMap((f) => [`  ${JSON.stringify(f.slice("ohlcv-".length, -".json".length))}:`, `    ${JSON.stringify(read(f))},`]),
    "};",
    "",
  ];
  return lines.join("\n");
}

if (process.env.WRITE_FIXTURE_DATA === "1") writeFileSync(MODULE, generate());

describe("fixture market data", () => {
  it("is the recorded files, byte for byte", () => {
    expect(RECORDED_TOKEN).toBe(read("token.json"));
    expect(Object.keys(RECORDED_CANDLES).sort()).toEqual(candleFiles.map((f) => f.slice(6, -5)));
    for (const f of candleFiles) expect(RECORDED_CANDLES[f.slice(6, -5)]).toBe(read(f));
    expect(readFileSync(MODULE, "utf8")).toBe(generate());
  });

  it("evaluates to the oracle's expected result in fixture mode", async () => {
    const expected = JSON.parse(read("expected.json")) as { priceUsdE18: string; liquidityUsdCents: string; poolsHashHex: string };
    const e = await evaluateLive(
      { coingecko: fixtureCoinGecko(), checkMint: async (m) => mintCheckFor("classic-revoked", m) },
      FIXTURE_MARKET.recordedMint,
      FIXTURE_MARKET.now,
    );
    expect(e.report.mode).toBe("fixture");
    expect(e.report.priceUsdE18).toBe(expected.priceUsdE18);
    expect(e.report.liquidityUsdCents).toBe(expected.liquidityUsdCents);
    // The oracle computes the pool-list hash; the signed method-2 hash is built on it.
    expect(e.report.poolListHashHex).toBe(expected.poolsHashHex);
    expect(e.args?.method).toBe(2);
    // The served bodies are the recorded texts (the mint is the recorded one here, so nothing is rewritten).
    expect(e.sources.find((s) => s.kind === "token")?.text).toBe(read("token.json"));
  });
});

describe("S4: fixture responses are labelled as rewritten recordings", () => {
  const MINT = "So11111111111111111111111111111111111111112".replace("So1", "Tk1");

  it("exports the notice, naming the rewrite", () => {
    expect(FIXTURE_NOTICE).toBe("SIMULATED: recorded mainnet BONK responses (12 Dec 2026) with the token address rewritten");
    expect(fixtureNotice()).toBe(FIXTURE_NOTICE);
    expect(fixtureNotice(FIXTURE_MARKET.recordedMint)).toBe(FIXTURE_NOTICE);
    expect(fixtureNotice(MINT)).toBe(`${FIXTURE_NOTICE} (${FIXTURE_MARKET.recordedMint} replaced by ${MINT})`);
  });

  it("exports the SHA-256 of each recorded file and of the whole recording", () => {
    const names = [...candleFiles, "token.json"];
    expect(FIXTURE_RECORDING.files).toEqual(names.map((file) => ({ file, sha256: sha256Hex(read(file)) })));
    const sums = names.map((file) => `${sha256Hex(read(file))}  ${file}\n`).join("");
    expect(FIXTURE_RECORDING.sha256).toBe(sha256Hex(sums));
    expect(FIXTURE_RECORDING.recordedMint).toBe(FIXTURE_MARKET.recordedMint);
  });

  it("traces a served body back to the recorded file it was rewritten from", async () => {
    const e = await evaluateLive(
      { coingecko: fixtureCoinGecko(), checkMint: async (m) => mintCheckFor("classic-revoked", m) },
      MINT,
      FIXTURE_MARKET.now,
    );
    expect(e.sources.length).toBeGreaterThan(1);
    for (const s of e.sources) {
      // What was served is not the recording (the mint differs), but undoing the rewrite gives it back exactly.
      expect(s.text).not.toBe(RECORDED_TOKEN);
      const original = fixtureOriginal(s.text, MINT);
      expect(original).not.toBeNull();
      expect(original!.sha256).toBe(sha256Hex(read(original!.file)));
    }
    expect(fixtureOriginal(e.sources[0]!.text.replace("}", " }"), MINT)).toBeNull();
  });
});
