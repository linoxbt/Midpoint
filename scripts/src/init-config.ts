/**
 * Initializes the program config once after deployment, hands admin to a
 * separate key, and on later runs verifies the config against the chain.
 *
 *   pnpm --filter @midpoint/scripts init-config -- \
 *     --cluster devnet --program-id <ID> \
 *     --authority ~/midpoint-keys/deployer.json \
 *     --admin <PUBKEY> [--admin-keypair ~/midpoint-keys/admin.json] \
 *     [--attester <PUBKEY>] [--rpc <URL>]
 *
 * initialize_config is accepted only from the program's upgrade authority
 * (the deployer), which becomes admin; set_config then proposes --admin, and
 * the handover completes when --admin signs accept_admin (pass
 * --admin-keypair to do it here, or run set-config --accept-admin later).
 *
 * --attester is needed only to create the config. On an existing config it
 * is optional: given, it must be the active attester or the scheduled one;
 * left out, the on-chain attester is reported, so re-running after an
 * attester rotation needs no attester key or stale pubkey. A config created
 * before migrate_config is migrated when its admin's keypair is at hand.
 */
import { PublicKey } from "@solana/web3.js";

import { acceptAdmin, migrateConfig } from "@midpoint/core/admin-instructions";
import { isBase58Pubkey } from "@midpoint/core/base58";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { initializeConfig, setConfig } from "@midpoint/core/instructions";
import { configPda } from "@midpoint/core/pda";
import { activeAttester, CONFIG_LEN, type ConfigAccount, decodeConfig } from "@midpoint/core/solana";

type Config = Required<ConfigAccount>;

import { connect, explorerTx, loadKeypair, main, parseArgs, required, send } from "./lib";

function pubkeyArg(args: Map<string, string>, name: string): string | null {
  const v = args.get(name);
  if (v === undefined) return null;
  if (!isBase58Pubkey(v)) throw new Error(`--${name} must be a base58 public key`);
  return v;
}

main(async () => {
  const args = parseArgs();
  const { cluster, connection } = await connect(args);
  const programId = pubkeyArg(args, "program-id");
  if (!programId) throw new Error("--program-id is required");
  const attester = pubkeyArg(args, "attester");
  const admin = pubkeyArg(args, "admin");
  if (!admin) throw new Error("--admin is required");
  const authority = loadKeypair(required(args, "authority"));
  const deployer = authority.publicKey.toBase58();
  const adminKeypair = args.has("admin-keypair") ? loadKeypair(required(args, "admin-keypair")) : null;
  if (adminKeypair && adminKeypair.publicKey.toBase58() !== admin) {
    throw new Error(`--admin-keypair is ${adminKeypair.publicKey.toBase58()}, not --admin ${admin}`);
  }
  const usdcMint = CLUSTER_INFO[cluster].usdcMint;
  if (deployer === admin) throw new Error("deployer and admin must be different keys");
  if (attester !== null && (attester === deployer || attester === admin)) {
    throw new Error("deployer, admin and attester must be three different keys");
  }

  const program = await connection.getAccountInfo(new PublicKey(programId));
  if (!program?.executable) throw new Error(`program ${programId} is not deployed on ${cluster}`);

  const [config] = configPda(programId);
  const read = async (): Promise<{ config: Config; len: number } | null> => {
    const acc = await connection.getAccountInfo(new PublicKey(config));
    return acc ? { config: decodeConfig(acc.data), len: acc.data.length } : null;
  };
  const chainNow = async (): Promise<number> =>
    (await connection.getBlockTime(await connection.getSlot("confirmed"))) ?? Math.floor(Date.now() / 1000);
  /** The keypair of the config's current admin, if this run holds it. */
  const adminSigner = (current: Config) =>
    current.admin === deployer ? authority : adminKeypair && current.admin === admin ? adminKeypair : null;

  let state = await read();
  if (!state) {
    if (!attester) throw new Error("--attester is required to create the config");
    const sig = await send(connection, [initializeConfig({ programId, authority: deployer, attester, usdcMint })], [authority]);
    console.log(`initialized config ${config}: ${explorerTx(cluster, sig)}`);
    state = await read();
  } else {
    console.log(`config ${config} already exists; verifying`);
  }
  if (!state) throw new Error("config not found after initialization");

  if (state.len < CONFIG_LEN) {
    const signer = adminSigner(state.config);
    if (!signer) {
      throw new Error(`config ${config} predates migrate_config; its admin ${state.config.admin} must run set-config --migrate`);
    }
    const sig = await send(connection, [migrateConfig({ programId, admin: signer.publicKey.toBase58() })], [signer]);
    console.log(`migrated config to ${CONFIG_LEN} bytes: ${explorerTx(cluster, sig)}`);
    state = (await read())!;
  }

  if (state.config.admin === deployer && state.config.pendingAdmin !== admin) {
    const sig = await send(connection, [setConfig({ programId, admin: deployer, newAdmin: admin })], [authority]);
    console.log(`proposed ${admin} as admin: ${explorerTx(cluster, sig)}`);
    state = (await read())!;
  }
  if (state.config.pendingAdmin === admin && adminKeypair) {
    const sig = await send(connection, [acceptAdmin({ programId, newAdmin: admin })], [adminKeypair]);
    console.log(`${admin} accepted the admin role: ${explorerTx(cluster, sig)}`);
    state = (await read())!;
  }

  const c = state.config;
  const now = await chainNow();
  const active = activeAttester(c, now);
  const problems: string[] = [];
  if (attester !== null && attester !== active && attester !== c.pendingAttester) {
    problems.push(`attester is ${active}, expected ${attester}`);
  }
  if (c.admin !== admin) {
    problems.push(
      c.pendingAdmin === admin
        ? `admin is still ${c.admin}: ${admin} must accept (set-config --accept-admin, or pass --admin-keypair)`
        : `admin is ${c.admin}, expected ${admin}`,
    );
  }
  if (c.usdcMint !== usdcMint) problems.push(`usdc mint is ${c.usdcMint}, expected ${usdcMint}`);
  if (c.paused) problems.push("program is paused");
  if (problems.length > 0) throw new Error(`config check failed:\n  ${problems.join("\n  ")}`);
  if (c.pendingAttester !== null && c.pendingAttester !== active) {
    console.log(`note: attester ${c.pendingAttester} is scheduled for ${new Date(Number(c.attesterActivatesAt) * 1000).toISOString()}`);
  }
  console.log(`config OK: admin ${c.admin}, active attester ${active}, usdc ${c.usdcMint}, not paused`);
});
