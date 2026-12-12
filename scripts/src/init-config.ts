/**
 * Initializes the program config once after deployment, then hands admin to
 * a separate key.
 *
 *   pnpm --filter @midpoint/scripts init-config -- \
 *     --cluster devnet --program-id <ID> \
 *     --authority ~/midpoint-keys/deployer.json \
 *     --attester <PUBKEY> --admin <PUBKEY> [--rpc <URL>]
 *
 * initialize_config is accepted only from the program's upgrade authority
 * (the deployer), which becomes admin; set_config then moves admin to --admin.
 * Re-running on an initialized config verifies it instead.
 */
import { PublicKey } from "@solana/web3.js";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { CLUSTER_INFO } from "@midpoint/core/clusters";
import { initializeConfig, setConfig } from "@midpoint/core/instructions";
import { configPda } from "@midpoint/core/pda";
import { type ConfigAccount, decodeConfig } from "@midpoint/core/solana";

import { connect, explorerTx, loadKeypair, main, parseArgs, required, send } from "./lib";

function pubkeyArg(args: Map<string, string>, name: string): string {
  const v = required(args, name);
  if (!isBase58Pubkey(v)) throw new Error(`--${name} must be a base58 public key`);
  return v;
}

main(async () => {
  const args = parseArgs();
  const { cluster, connection } = await connect(args);
  const programId = pubkeyArg(args, "program-id");
  const attester = pubkeyArg(args, "attester");
  const admin = pubkeyArg(args, "admin");
  const authority = loadKeypair(required(args, "authority"));
  const usdcMint = CLUSTER_INFO[cluster].usdcMint;
  if (new Set([authority.publicKey.toBase58(), attester, admin]).size !== 3) {
    throw new Error("deployer, admin and attester must be three different keys");
  }

  const program = await connection.getAccountInfo(new PublicKey(programId));
  if (!program?.executable) throw new Error(`program ${programId} is not deployed on ${cluster}`);

  const [config] = configPda(programId);
  const read = async (): Promise<ConfigAccount | null> => {
    const acc = await connection.getAccountInfo(new PublicKey(config));
    return acc ? decodeConfig(acc.data) : null;
  };

  let current = await read();
  if (!current) {
    const sig = await send(connection, [initializeConfig({ programId, authority: authority.publicKey.toBase58(), attester, usdcMint })], [authority]);
    console.log(`initialized config ${config}: ${explorerTx(cluster, sig)}`);
    current = await read();
  } else {
    console.log(`config ${config} already exists; verifying`);
  }
  if (!current) throw new Error("config not found after initialization");

  if (current.admin === authority.publicKey.toBase58() && current.admin !== admin) {
    const sig = await send(connection, [setConfig({ programId, admin: current.admin, newAdmin: admin })], [authority]);
    console.log(`moved admin to ${admin}: ${explorerTx(cluster, sig)}`);
    current = (await read())!;
  }

  const problems: string[] = [];
  if (current.attester !== attester) problems.push(`attester is ${current.attester}, expected ${attester}`);
  if (current.admin !== admin) problems.push(`admin is ${current.admin}, expected ${admin}`);
  if (current.usdcMint !== usdcMint) problems.push(`usdc mint is ${current.usdcMint}, expected ${usdcMint}`);
  if (current.paused) problems.push("program is paused");
  if (problems.length > 0) throw new Error(`config check failed:\n  ${problems.join("\n  ")}`);
  console.log(`config OK: admin ${current.admin}, attester ${current.attester}, usdc ${current.usdcMint}, not paused`);
});
