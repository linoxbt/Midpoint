/**
 * Generates the attester keypair: the key that signs reference prices.
 *
 *   pnpm --filter @midpoint/scripts gen-attester-key [--out ~/midpoint-keys/attester]
 *
 * Writes two owner-only files outside the repository and never prints the secret:
 *   <out>.json  solana-keygen format, for the CLI and init-config
 *   <out>.env   ATTESTER_SECRET_KEY=<base58 64 bytes>, to paste into the host's env settings
 * Keep the attester separate from the deployer and admin keys (spec: deploy sequence).
 */
import { Keypair } from "@solana/web3.js";

import { base58Encode } from "@midpoint/core/base58";

import { expandHome, main, parseArgs, writeSecretFile } from "./lib";

main(async () => {
  const args = parseArgs();
  const out = expandHome(args.get("out") ?? "~/midpoint-keys/attester");
  const kp = Keypair.generate();
  writeSecretFile(`${out}.json`, JSON.stringify(Array.from(kp.secretKey)));
  writeSecretFile(`${out}.env`, `ATTESTER_SECRET_KEY=${base58Encode(kp.secretKey)}\n`);
  console.log(`attester public key: ${kp.publicKey.toBase58()}`);
  console.log(`keypair:  ${out}.json (mode 600)`);
  console.log(`env line: ${out}.env (mode 600). Set it as a server-only variable; never commit it.`);
});
