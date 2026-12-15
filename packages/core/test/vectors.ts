/** Loads the golden vectors in test-vectors/, shared with the Rust suite. */
import { readFileSync } from "node:fs";

function load<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../../test-vectors/${name}`, import.meta.url), "utf8")) as T;
}

type Outcome<K extends string> = { [P in K]: string } | { error: string };

export interface MathFile {
  payment_usdc: {
    name: string;
    token_amount: string;
    token_decimals: number;
    price_usd_e18: string;
    usdc_decimals: number;
    discount_bps: number;
    expected: Outcome<"payment_usdc">;
  }[];
  price_usd_e18: { name: string; input: string; expected: Outcome<"price_usd_e18"> }[];
}

export interface VectorPool {
  address: string;
  reserve_usd_cents: string;
  estimate_usd_e18: string;
}

export interface MessageFields {
  genesis_hash: string;
  program_id: string;
  deal: string;
  token_mint: string;
  created_at: string;
  price_usd_e18: string;
  liquidity_usd_cents: string;
  pool_count: number;
  pools_hash: string;
  method: number;
  flags: number;
  window_secs: number;
  issued_at: string;
  expires_at: string;
}

export interface MessageFile {
  message_len: number;
  offsets: Record<string, number>;
  messages: { name: string; fields: MessageFields; expected: { message_hex: string; digest_hex: string } }[];
  decode_errors: { name: string; message_hex: string; error: string }[];
  pools_hash: { name: string; pools: VectorPool[]; expected: Outcome<"pools_hash"> }[];
  /** Method 2: pools_hash bound to the logged responses, evaluation time and engine. */
  pools_hash_v2: {
    name: string;
    pool_list_hash: string;
    sources: { kind: "token" | "candles"; pool: string | null; sha256: string; fetched_at_ms: string }[];
    evaluated_at: string;
    engine: number;
    expected: { sources_digest: string; pools_hash: string };
  }[];
  /** Buy requests: the bid PDA (from buyer and bid_id) sits in the deal field. */
  bid_messages: {
    name: string;
    buyer: string;
    bid_id: string;
    bump: number;
    fields: MessageFields;
    expected: { message_hex: string; digest_hex: string };
  }[];
}

export const mathVectors = load<MathFile>("math.json");
export const messageVectors = load<MessageFile>("message.json");
