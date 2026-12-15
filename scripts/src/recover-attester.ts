/**
 * Replaces a lost attester key at once (no rotation delay):
 *
 *   pnpm --filter @midpoint/scripts recover-attester -- \
 *     --cluster devnet --program-id <ID> \
 *     --upgrade-authority ~/midpoint-keys/deployer.json --attester <PUBKEY>
 *
 * Signed by the program's upgrade authority, never the admin: the admin can
 * only schedule a rotation, which waits ATTESTER_ROTATION_DELAY_SECS. Use it
 * when the host holding the attester key is gone. Reads the config back and
 * checks the new key is the active attester.
 */
import { PublicKey } from "@solana/web3.js";

import { isBase58Pubkey } from "@midpoint/core/base58";
import { recoverAttester } from "@midpoint/core/instructions";
import { configPda } from "@midpoint/core/pda";
import { activeAttester, decodeConfig } from "@midpoint/core/solana";

import { connect, explorerTx, loadKeypair, main, parseArgs, required, send } from "./lib";

main(async () => {
  const args = parseArgs();
  const programId = required(args, "program-id");
  const attester = required(args, "attester");
  if (!isBase58Pubkey(programId)) throw new Error("--program-id must be a base58 public key");
  if (!isBase58Pubkey(attester)) throw new Error("--attester must be a base58 public key");
  const authority = loadKeypair(required(args, "upgrade-authority"));

  const { cluster, connection } = await connect(args);
  const [config] = configPda(programId);
  const read = async () => {
    const acc = await connection.getAccountInfo(new PublicKey(config));
    if (!acc) throw new Error(`config ${config} not found on ${cluster}`);
    const slot = await connection.getSlot("confirmed");
    const now = (await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
    return activeAttester(decodeConfig(acc.data), now);
  };

  console.log(`${cluster} config ${config}: active attester ${await read()}`);
  console.log(`replacing it with ${attester}, signed by upgrade authority ${authority.publicKey.toBase58()}`);
  const ix = recoverAttester({ programId, authority: authority.publicKey.toBase58(), attester });
  const sig = await send(connection, [ix], [authority]);
  console.log(`sent: ${explorerTx(cluster, sig)}`);
  const now = await read();
  if (now !== attester) throw new Error(`active attester is ${now}, not ${attester}`);
  console.log(`config OK: active attester ${now}`);
});
