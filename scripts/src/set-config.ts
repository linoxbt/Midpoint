/**
 * Admin operations on a deployed program's config: pause, unpause, rotate the
 * attester, hand admin to another key.
 *
 *   pnpm --filter @midpoint/scripts set-config -- \
 *     --cluster devnet --program-id <ID> --admin ~/midpoint-keys/admin.json \
 *     [--pause | --unpause] [--attester <PUBKEY>] [--new-admin <PUBKEY>] \
 *     [--rpc <URL>] [--dry-run]
 *
 * Shows the change before sending it, sends one set_config transaction signed
 * by the admin, then reads the config back and checks it. Pausing stops
 * create_deal and take; cancel always works, so sellers can still reclaim
 * their tokens.
 */
import { PublicKey } from "@solana/web3.js";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { setConfig } from "@midpoint/core/instructions";
import { configPda } from "@midpoint/core/pda";
import { type ConfigAccount, decodeConfig } from "@midpoint/core/solana";

import { connect, explorerTx, loadKeypair, main, parseArgs, required, send } from "./lib";

const KNOWN = new Set(["cluster", "program-id", "admin", "pause", "unpause", "attester", "new-admin", "rpc", "dry-run"]);

function optionalPubkey(args: Map<string, string>, name: string): string | null {
  const v = args.get(name);
  if (v === undefined) return null;
  if (!isBase58Pubkey(v)) throw new Error(`--${name} must be a base58 public key`);
  return v;
}

main(async () => {
  const args = parseArgs();
  for (const k of args.keys()) if (!KNOWN.has(k)) throw new Error(`unknown option --${k}`);
  if (args.has("pause") && args.has("unpause")) throw new Error("--pause and --unpause are mutually exclusive");

  const programId = required(args, "program-id");
  if (!isBase58Pubkey(programId)) throw new Error("--program-id must be a base58 public key");
  const admin = loadKeypair(required(args, "admin"));
  const attester = optionalPubkey(args, "attester");
  const newAdmin = optionalPubkey(args, "new-admin");
  const paused = args.has("pause") ? true : args.has("unpause") ? false : null;
  if (attester === null && newAdmin === null && paused === null) {
    throw new Error("nothing to change: pass --pause, --unpause, --attester or --new-admin");
  }

  const { cluster, connection } = await connect(args);
  const [config] = configPda(programId);
  const read = async (): Promise<ConfigAccount> => {
    const acc = await connection.getAccountInfo(new PublicKey(config));
    if (!acc) throw new Error(`config ${config} not found on ${cluster}: run init-config first`);
    return decodeConfig(acc.data);
  };

  const before = await read();
  if (before.admin !== admin.publicKey.toBase58()) {
    throw new Error(`--admin is ${admin.publicKey.toBase58()}, but the config's admin is ${before.admin}`);
  }
  if (attester !== null && (attester === before.admin || attester === newAdmin)) {
    throw new Error("the attester must be a different key from the admin");
  }

  const changes: string[] = [];
  if (paused !== null && paused !== before.paused) changes.push(`paused: ${before.paused} -> ${paused}`);
  if (attester !== null && attester !== before.attester) changes.push(`attester: ${before.attester} -> ${attester}`);
  if (newAdmin !== null && newAdmin !== before.admin) changes.push(`admin: ${before.admin} -> ${newAdmin}`);
  if (changes.length === 0) {
    console.log(`config ${config} already matches; nothing sent`);
    return;
  }
  console.log(`${cluster} config ${config}:\n  ${changes.join("\n  ")}`);
  if (args.has("dry-run")) {
    console.log("dry run: nothing sent");
    return;
  }

  const sig = await send(
    connection,
    [setConfig({ programId, admin: before.admin, attester, paused, newAdmin })],
    [admin],
  );
  console.log(`sent: ${explorerTx(cluster, sig)}`);

  const after = await read();
  const problems: string[] = [];
  if (paused !== null && after.paused !== paused) problems.push(`paused is ${after.paused}`);
  if (attester !== null && after.attester !== attester) problems.push(`attester is ${after.attester}`);
  if (newAdmin !== null && after.admin !== newAdmin) problems.push(`admin is ${after.admin}`);
  if (problems.length > 0) throw new Error(`config check failed after sending:\n  ${problems.join("\n  ")}`);
  console.log(`config OK: admin ${after.admin}, attester ${after.attester}, ${after.paused ? "PAUSED" : "not paused"}`);
});
