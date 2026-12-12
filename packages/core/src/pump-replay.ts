/**
 * The Pump Test recording: a real price spike, replayed on the /replay page.
 * Written by scripts/src/record-replay.ts; see fixtures/pump-replay/README.md.
 */
import recording from "../fixtures/pump-replay/recording.json" with { type: "json" };
import { REPLAY_RECORDING_VERSION, type ReplayRecording } from "./replay";

function checked(rec: ReplayRecording): ReplayRecording {
  if (rec.version !== REPLAY_RECORDING_VERSION) throw new RangeError(`unsupported replay recording version ${rec.version}`);
  return rec;
}

export const PUMP_REPLAY: ReplayRecording = checked(recording as ReplayRecording);
