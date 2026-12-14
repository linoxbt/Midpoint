/**
 * The Pump Test on its recorded data (Punch on PumpSwap, 11 Dec 2026): real,
 * unmodified CoinGecko responses replayed through the same guard code, with
 * the live signer's window rule (completed minutes only) and no look-ahead.
 */
import { describe, expect, it } from "vitest";

import { evaluateReplay, replayMoment } from "../src/evaluate";
import { PUMP_REPLAY } from "../src/pump-replay";
import { recordedMintCheck, replayCoinGecko } from "../src/replay";

const deps = { coingecko: replayCoinGecko(PUMP_REPLAY), checkMint: async () => recordedMintCheck(PUMP_REPLAY) };
const { mint, event } = PUMP_REPLAY;
const SECOND_POOL = "HNPsPeDXAPN5keviUiJjzpGfATPNZb5PKpxtg1ex6kLp";

describe("Pump Test recording", () => {
  it("run 1: the 08:03 minute, evaluated when it closed (08:04:00 UTC), would sign", async () => {
    const { report } = await evaluateReplay(deps, mint, event.calmAt);
    expect(report.evaluatedAt).toBe(event.calmAt + 60);
    expect(new Date(report.evaluatedAt * 1000).toISOString()).toBe("2026-12-11T08:04:00.000Z");
    expect(report).toMatchObject({ mode: "replay", decision: "accepted", priceUsdE18: "625138107998967", poolCount: 2 });
    expect(report.guards.guard1Liquidity.detail).toBe("$416,782.59 across 2 pools (minimum $50,000)");
  });

  it("run 2: the 08:13 spike minute, evaluated when it closed (08:14:00 UTC), is refused by guard 2", async () => {
    const { report } = await evaluateReplay(deps, mint, event.spikeAt);
    expect(replayMoment(event.spikeAt)).toBe(event.spikeAt + 60);
    expect(new Date(report.evaluatedAt * 1000).toISOString()).toBe("2026-12-11T08:14:00.000Z");
    expect(report).toMatchObject({ decision: "rejected", reason: "guard2_excluded_share" });
    // The spike minute is inside the window, but its weight is capped: the close stays 173% above the estimate.
    const spikePool = report.pools.find((p) => p.address === event.pool)!;
    expect(spikePool).toMatchObject({ status: "excluded", reason: "deviation", deviation: "1.729812", candleCount: 30 });
    expect(report.pools.find((p) => p.address === SECOND_POOL)).toMatchObject({ status: "excluded", deviation: "1.657822" });
    expect(report.guards.guard2Deviation.detail).toBe("2 of 2 pools excluded, holding 100% of reserves (limit 50%)");
  });
});
