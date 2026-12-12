import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { COINGECKO_PRO_BASE } from "../src/coingecko";
import { HttpError } from "../src/http";
import { parseRecordedAccount, recordedMintCheck, replayCoinGecko, replayFetch } from "../src/replay";
import { mintAccount } from "./builders";

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function rpcText(account: ReturnType<typeof mintAccount> | null): string {
  const value = account && {
    owner: account.owner,
    lamports: Number(account.lamports),
    executable: account.executable,
    data: [Buffer.from(account.data).toString("base64"), "base64"],
  };
  return JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value } });
}

describe("replay recordings", () => {
  it("reads a recorded getAccountInfo response and applies the mainnet token rules", () => {
    const ok = recordedMintCheck({
      mint: MINT,
      token2022Build: false,
      mintAccount: { text: rpcText(mintAccount("classic-revoked")), fetchedAtMs: 0 },
    });
    expect(ok.ok).toBe(true);
    const frozen = recordedMintCheck({
      mint: MINT,
      token2022Build: false,
      mintAccount: { text: rpcText(mintAccount("classic-freeze-authority")), fetchedAtMs: 0 },
    });
    expect(frozen).toMatchObject({ ok: false, code: "FreezeAuthorityActive" });
    // The classic build refuses Token-2022 mints; the token2022 build takes metadata-only ones.
    const t22 = { mint: MINT, mintAccount: { text: rpcText(mintAccount("token2022-metadata")), fetchedAtMs: 0 } };
    expect(recordedMintCheck({ ...t22, token2022Build: false })).toMatchObject({ ok: false, code: "UnsupportedTokenProgram" });
    expect(recordedMintCheck({ ...t22, token2022Build: true }).ok).toBe(true);
    expect(parseRecordedAccount(rpcText(null))).toBeNull();
    expect(() => parseRecordedAccount(JSON.stringify({ error: { code: -32000 } }))).toThrow(RangeError);
  });

  it("serves recorded URLs exactly and nothing else", async () => {
    const url = `${COINGECKO_PRO_BASE}/onchain/networks/solana/tokens/${MINT}?include=top_pools`;
    const fetch = replayFetch({ responses: [{ url, fetchedUrl: "x", fetchedAtMs: 0, text: '{"a":1}' }] });
    const init = { headers: {}, signal: AbortSignal.timeout(1000) };
    expect(await (await fetch(url, init)).text()).toBe('{"a":1}');
    expect((await fetch(`${url}&x=1`, init)).status).toBe(404);
    await expect(replayCoinGecko({ responses: [] }).token(MINT)).rejects.toBeInstanceOf(HttpError);
  });

  it("S13: the replay module imports no signing code", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/replay.ts", import.meta.url)), "utf8");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).not.toContain("./attest");
    expect(imports.some((i) => i!.includes("@noble/curves"))).toBe(false);
  });
});
