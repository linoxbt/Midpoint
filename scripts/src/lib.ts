/**
 * Shared helpers for the operator scripts: argument parsing, keypair files,
 * cluster checks, and sending core's dependency-free instructions with web3.js.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

import {
  Connection,
  Keypair,
  PublicKey,
  sendAndConfirmTransaction,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";

import { assertClusterMatches, CLUSTER_INFO, type DeployCluster, parseCluster } from "@midpoint/core/clusters";
import type { Instruction } from "@midpoint/core/instructions";

export const PUBLIC_RPC: Record<DeployCluster, string> = {
  devnet: "https://api.devnet.solana.com",
  "mainnet-beta": "https://api.mainnet-beta.solana.com",
};

/** --name value and --flag arguments. */
export function parseArgs(argv: readonly string[] = process.argv.slice(2)): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") continue; // pnpm forwards the separator
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out.set(a.slice(2), "true");
    else {
      out.set(a.slice(2), next);
      i++;
    }
  }
  return out;
}

export function required(args: Map<string, string>, name: string): string {
  const v = args.get(name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
}

export function expandHome(path: string): string {
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(path);
}

/** Reads a solana-keygen JSON keypair file. */
export function loadKeypair(path: string): Keypair {
  const bytes = JSON.parse(readFileSync(expandHome(path), "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

/** Writes a file readable only by the owner, refusing to overwrite. */
export function writeSecretFile(path: string, contents: string): void {
  const full = expandHome(path);
  if (existsSync(full)) throw new Error(`${full} already exists; refusing to overwrite a key`);
  const repo = resolve(dirname(new URL(import.meta.url).pathname), "../..");
  if (full.startsWith(repo + "/")) throw new Error(`refusing to write a secret inside the repository (${full})`);
  mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
  writeFileSync(full, contents, { mode: 0o600, flag: "wx" });
  chmodSync(full, 0o600);
}

export interface ClusterConnection {
  cluster: DeployCluster;
  connection: Connection;
}

/** Connects and checks that the RPC really serves the named cluster. */
export async function connect(args: Map<string, string>): Promise<ClusterConnection> {
  const cluster = parseCluster(args.get("cluster") ?? "devnet");
  if (cluster === "localnet") throw new Error("scripts run against devnet or mainnet-beta");
  const url = args.get("rpc") ?? process.env.RPC_URL ?? PUBLIC_RPC[cluster];
  const connection = new Connection(url, "confirmed");
  if (args.has("local-validator")) {
    // Rehearsal: a solana-test-validator running the devnet build has its own
    // genesis hash. Allowed only on this machine, so it can never mask a
    // wrong remote RPC.
    if (!isLoopbackUrl(url)) throw new Error("--local-validator needs an RPC on localhost or 127.0.0.1");
    return { cluster, connection };
  }
  assertClusterMatches(cluster, { genesisHash: await connection.getGenesisHash() });
  return { cluster, connection };
}

export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function toWeb3(ix: Instruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: Buffer.from(ix.data),
  });
}

export async function send(
  connection: Connection,
  instructions: readonly (Instruction | TransactionInstruction)[],
  signers: readonly Keypair[],
): Promise<string> {
  const tx = new Transaction();
  for (const ix of instructions) tx.add(ix instanceof TransactionInstruction ? ix : toWeb3(ix));
  return sendAndConfirmTransaction(connection, tx, [...signers], { commitment: "confirmed" });
}

export function explorerTx(cluster: DeployCluster, signature: string): string {
  const c = CLUSTER_INFO[cluster].explorerCluster;
  return `https://explorer.solana.com/tx/${signature}${c ? `?cluster=${c}` : ""}`;
}

export function main(fn: () => Promise<void>): void {
  fn().catch((e: unknown) => {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
