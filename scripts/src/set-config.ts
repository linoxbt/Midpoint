/**
 * Admin operations on a deployed program's config.
 *
 *   pnpm --filter @midpoint/scripts set-config -- \
 *     --cluster devnet --program-id <ID> --admin ~/midpoint-keys/admin.json \
 *     [--pause | --unpause] [--attester <PUBKEY> | --cancel-rotation] \
 *     [--new-admin <PUBKEY>] [--rpc <URL>] [--dry-run]
 *
 *   # the proposed admin completes a handover:
 *   ... set-config -- --cluster devnet --program-id <ID> --admin <new admin keypair> --accept-admin
 *
 *   # grow a config created before the rotation fields existed (idempotent):
 *   ... set-config -- --cluster devnet --program-id <ID> --admin <admin keypair> --migrate
 *   (also: pnpm --filter @midpoint/scripts migrate-config -- --cluster devnet ...)
 *
 * - --pause / --unpause apply at once. Pausing stops create_deal, take,
 *   create_bid and fill_bid; cancel and cancel_bid always work.
 * - --attester schedules a new attester key: the program keeps accepting the
 *   current key for ATTESTER_ROTATION_DELAY_SECS (7 days and 1 hour,
 *   longer than any deal or bid lives), then only the new
 *   one. --cancel-rotation drops a scheduled key.
 * - --new-admin proposes a key; that key then runs --accept-admin.
 *
 * Shows the change before sending it, sends one transaction signed by
 * --admin, then reads the config back and checks it.
 */
import { PublicKey } from "@solana/web3.js";

import { acceptAdmin, migrateConfig } from "@midpoint/core/admin-instructions";
import { isBase58Pubkey } from "@midpoint/core/base58";
import { type Instruction, setConfig } from "@midpoint/core/instructions";
import { ATTESTER_ROTATION_DELAY_SECS } from "@midpoint/core/onchain";
import { configPda } from "@midpoint/core/pda";
import { activeAttester, CONFIG_LEN, type ConfigAccount, decodeConfig } from "@midpoint/core/solana";

type Config = Required<ConfigAccount>;

import { connect, explorerTx, loadKeypair, main, parseArgs, required, send } from "./lib";

const KNOWN = new Set([
  "cluster",
  "program-id",
  "admin",
  "pause",
  "unpause",
  "attester",
  "cancel-rotation",
  "new-admin",
  "accept-admin",
  "migrate",
  "rpc",
  "dry-run",
  "local-validator",
]);

function optionalPubkey(args: Map<string, string>, name: string): string | null {
  const v = args.get(name);
  if (v === undefined) return null;
  if (!isBase58Pubkey(v)) throw new Error(`--${name} must be a base58 public key`);
  return v;
}

const when = (secs: bigint) => new Date(Number(secs) * 1000).toISOString();

function describe(c: Config, nowSecs: number): string {
  const lines = [`admin ${c.admin}`, `active attester ${activeAttester(c, nowSecs)}`, c.paused ? "PAUSED" : "not paused"];
  if (c.pendingAttester !== null && activeAttester(c, nowSecs) !== c.pendingAttester) {
    lines.push(`attester ${c.pendingAttester} scheduled for ${when(c.attesterActivatesAt)}`);
  }
  if (c.pendingAdmin !== null) lines.push(`admin ${c.pendingAdmin} proposed, not yet accepted`);
  return lines.join(", ");
}

main(async () => {
  const args = parseArgs();
  for (const k of args.keys()) if (!KNOWN.has(k)) throw new Error(`unknown option --${k}`);
  if (args.has("pause") && args.has("unpause")) throw new Error("--pause and --unpause are mutually exclusive");
  if (args.has("attester") && args.has("cancel-rotation")) throw new Error("--attester and --cancel-rotation are mutually exclusive");
  const accept = args.has("accept-admin");
  const migrate = args.has("migrate");
  const setOptions = ["pause", "unpause", "attester", "cancel-rotation", "new-admin"].filter((k) => args.has(k));
  if ((accept || migrate) && (setOptions.length > 0 || (accept && migrate))) {
    throw new Error("--accept-admin and --migrate are each sent on their own");
  }

  const programId = required(args, "program-id");
  if (!isBase58Pubkey(programId)) throw new Error("--program-id must be a base58 public key");
  const signer = loadKeypair(required(args, "admin"));
  const signerKey = signer.publicKey.toBase58();
  const attesterArg = optionalPubkey(args, "attester");
  const newAdmin = optionalPubkey(args, "new-admin");
  const paused = args.has("pause") ? true : args.has("unpause") ? false : null;
  if (!accept && !migrate && setOptions.length === 0) {
    throw new Error("nothing to change: pass --pause, --unpause, --attester, --cancel-rotation, --new-admin, --accept-admin or --migrate");
  }

  const { cluster, connection } = await connect(args);
  const [config] = configPda(programId);
  const read = async (): Promise<{ config: Config; len: number; nowSecs: number }> => {
    const acc = await connection.getAccountInfo(new PublicKey(config));
    if (!acc) throw new Error(`config ${config} not found on ${cluster}: run init-config first`);
    const slot = await connection.getSlot("confirmed");
    const nowSecs = (await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
    return { config: decodeConfig(acc.data), len: acc.data.length, nowSecs };
  };

  const before = await read();
  const c = before.config;
  console.log(`${cluster} config ${config} (${before.len} bytes): ${describe(c, before.nowSecs)}`);

  let ix: Instruction;
  const changes: string[] = [];
  if (migrate) {
    if (c.admin !== signerKey) throw new Error(`--admin is ${signerKey}, but the config's admin is ${c.admin}`);
    if (before.len >= CONFIG_LEN) {
      console.log("config already has the current layout; nothing sent");
      return;
    }
    changes.push(`migrate_config: ${before.len} -> ${CONFIG_LEN} bytes (the admin pays the extra rent)`);
    ix = migrateConfig({ programId, admin: signerKey });
  } else if (accept) {
    if (c.pendingAdmin !== signerKey) {
      throw new Error(`--admin is ${signerKey}, but the proposed admin is ${c.pendingAdmin ?? "nobody"}`);
    }
    changes.push(`accept_admin: admin ${c.admin} -> ${signerKey}`);
    ix = acceptAdmin({ programId, newAdmin: signerKey });
  } else {
    if (c.admin !== signerKey) throw new Error(`--admin is ${signerKey}, but the config's admin is ${c.admin}`);
    if (before.len < CONFIG_LEN) throw new Error("this config predates scheduled rotations: run --migrate first");
    const active = activeAttester(c, before.nowSecs);
    const attester = args.has("cancel-rotation") ? active : attesterArg;
    if (attester !== null && (attester === c.admin || attester === newAdmin)) {
      throw new Error("the attester must be a different key from the admin");
    }
    if (paused !== null && paused !== c.paused) changes.push(`paused: ${c.paused} -> ${paused} (at once)`);
    if (attester !== null) {
      if (attester === active) {
        if (c.pendingAttester !== null && c.pendingAttester !== active) changes.push(`cancel the rotation to ${c.pendingAttester}`);
      } else if (attester === c.pendingAttester) {
        console.log(`attester ${attester} is already scheduled for ${when(c.attesterActivatesAt)}`);
      } else {
        changes.push(`schedule attester ${attester}: active ${ATTESTER_ROTATION_DELAY_SECS} s after this lands (current: ${active})`);
      }
    }
    if (newAdmin !== null) {
      if (newAdmin === c.admin) {
        if (c.pendingAdmin !== null) changes.push(`withdraw the proposal of ${c.pendingAdmin} as admin`);
      } else if (newAdmin !== c.pendingAdmin) {
        changes.push(`propose admin ${newAdmin} (it must then run --accept-admin)`);
      }
    }
    ix = setConfig({ programId, admin: signerKey, attester, paused, newAdmin });
  }
  if (changes.length === 0) {
    console.log("config already matches; nothing sent");
    return;
  }
  console.log(`  ${changes.join("\n  ")}`);
  if (args.has("dry-run")) {
    console.log("dry run: nothing sent");
    return;
  }

  const sig = await send(connection, [ix], [signer]);
  console.log(`sent: ${explorerTx(cluster, sig)}`);

  const after = await read();
  const a = after.config;
  const problems: string[] = [];
  if (migrate && after.len !== CONFIG_LEN) problems.push(`config is ${after.len} bytes`);
  if (accept && (a.admin !== signerKey || a.pendingAdmin !== null)) problems.push(`admin is ${a.admin}`);
  if (paused !== null && a.paused !== paused) problems.push(`paused is ${a.paused}`);
  if (attesterArg !== null && attesterArg !== activeAttester(a, after.nowSecs) && a.pendingAttester !== attesterArg) {
    problems.push(`attester ${attesterArg} is neither active nor scheduled`);
  }
  if (args.has("cancel-rotation") && a.pendingAttester !== null && activeAttester(a, after.nowSecs) !== a.pendingAttester) {
    problems.push(`a rotation to ${a.pendingAttester} is still scheduled`);
  }
  if (newAdmin !== null && newAdmin !== a.admin && a.pendingAdmin !== newAdmin) problems.push(`proposed admin is ${a.pendingAdmin}`);
  if (problems.length > 0) throw new Error(`config check failed after sending:\n  ${problems.join("\n  ")}`);
  console.log(`config OK: ${describe(a, after.nowSecs)}`);
});
