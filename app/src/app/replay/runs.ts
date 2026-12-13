import type { PoolReport } from "@midpoint/core/guards";
import { PUMP_REPLAY } from "@midpoint/core/pump-replay";

import { type ReplayBody, runReplay } from "@/server/services/replay";

/** Both runs of the Pump Test. The recording never changes, so the result is computed once and cached. */
export async function replayRuns(): Promise<[ReplayBody, ReplayBody]> {
  "use cache";
  const { event } = PUMP_REPLAY;
  return Promise.all([runReplay(PUMP_REPLAY, event.calmAt), runReplay(PUMP_REPLAY, event.spikeAt)]);
}

/** The spiking pool's row in a run's report. */
export function spikeRow(body: ReplayBody): PoolReport | undefined {
  return body.guardReport.pools.find((p) => p.address === PUMP_REPLAY.event.pool);
}

export function pct(value: string | null): string {
  return value === null ? "—" : `${(Number(value) * 100).toFixed(1)}%`;
}

/** "above" or "below" the estimate, for the spiking pool. */
export function direction(row: PoolReport | undefined): "above" | "below" {
  return row?.liveUsd && row.estimateUsd && Number(row.liveUsd) < Number(row.estimateUsd) ? "below" : "above";
}
