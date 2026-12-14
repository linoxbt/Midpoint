/**
 * Solana reads for the signer and the web app: a small JSON-RPC client, the
 * SPL Token / Token-2022 mint parser, the token rules (guard 4), and decoders
 * for Midpoint's Deal and Config accounts.
 *
 * The mint rules mirror programs/midpoint/src/token_rules.rs check for check
 * and in the same order, so a token the program would refuse is refused here
 * first, with the program's error name. The decoders are tested against
 * accounts the program itself wrote (test/fixtures/accounts.json).
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";

import { base58Encode } from "./base58";
import { CodedError } from "./errors";
import { MAX_TOKEN_DECIMALS } from "./onchain";

export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

// ---------------------------------------------------------------------------
// JSON-RPC
// ---------------------------------------------------------------------------

export class RpcError extends CodedError<"RpcFailed"> {
  constructor(method: string, message: string) {
    super("RpcFailed", `${method}: ${message}`);
  }
}

export interface AccountData {
  owner: string;
  lamports: bigint;
  executable: boolean;
  data: Uint8Array;
}

export type RpcFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

export interface SolanaRpcOptions {
  fetch?: RpcFetch;
  timeoutMs?: number;
  commitment?: "processed" | "confirmed" | "finalized";
}

/** JSON-RPC over fetch. Error messages never include the URL: it may hold a paid key. */
export class SolanaRpc {
  constructor(
    private readonly url: string,
    private readonly opts: SolanaRpcOptions = {},
  ) {}

  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    const fetchFn = this.opts.fetch ?? (globalThis.fetch as unknown as RpcFetch);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 10_000);
    let status: number;
    let text: string;
    try {
      const res = await fetchFn(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: controller.signal,
      });
      status = res.status;
      text = await res.text();
    } catch (e) {
      throw new RpcError(method, controller.signal.aborted ? "timed out" : (e as Error).message);
    } finally {
      clearTimeout(timer);
    }
    if (status !== 200) throw new RpcError(method, `HTTP ${status}`);
    let body: { result?: T; error?: { code: number; message: string } };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      throw new RpcError(method, "response is not JSON");
    }
    if (body.error) throw new RpcError(method, `${body.error.code} ${body.error.message}`);
    if (!("result" in body)) throw new RpcError(method, "no result");
    return body.result as T;
  }

  async getAccountInfo(address: string): Promise<AccountData | null> {
    const r = await this.call<{
      value: { owner: string; lamports: number; executable: boolean; data: [string, string] } | null;
    }>("getAccountInfo", [address, { encoding: "base64", commitment: this.opts.commitment ?? "confirmed" }]);
    if (!r.value) return null;
    if (r.value.data[1] !== "base64") throw new RpcError("getAccountInfo", "unexpected encoding");
    return {
      owner: r.value.owner,
      lamports: BigInt(r.value.lamports),
      executable: r.value.executable,
      data: base64ToBytes(r.value.data[0]),
    };
  }

  /** Every account a program owns that matches the filters, decoded from base64. */
  async getProgramAccounts(programId: string, filters: unknown[]): Promise<{ pubkey: string; account: AccountData }[]> {
    const rows = await this.call<
      { pubkey: string; account: { owner: string; lamports: number; executable: boolean; data: [string, string] } }[]
    >("getProgramAccounts", [programId, { encoding: "base64", commitment: this.opts.commitment ?? "confirmed", filters }]);
    if (!Array.isArray(rows)) throw new RpcError("getProgramAccounts", "expected an array");
    return rows.map((r) => {
      if (r.account.data[1] !== "base64") throw new RpcError("getProgramAccounts", "unexpected encoding");
      return {
        pubkey: r.pubkey,
        account: {
          owner: r.account.owner,
          lamports: BigInt(r.account.lamports),
          executable: r.account.executable,
          data: base64ToBytes(r.account.data[0]),
        },
      };
    });
  }

  getGenesisHash(): Promise<string> {
    return this.call<string>("getGenesisHash");
  }

  /** Newest first. Each entry is a signature and whether that transaction failed. */
  async getSignaturesForAddress(address: string, limit = 25): Promise<{ signature: string; failed: boolean }[]> {
    const rows = await this.call<{ signature: string; err: unknown }[]>("getSignaturesForAddress", [
      address,
      { limit, commitment: this.commitmentAtLeastConfirmed() },
    ]);
    if (!Array.isArray(rows)) throw new RpcError("getSignaturesForAddress", "expected an array");
    return rows.map((r) => ({ signature: r.signature, failed: r.err !== null && r.err !== undefined }));
  }

  /** The raw `getTransaction` result (encoding "json", versions up to 0), or null when unknown. */
  getTransactionJson(signature: string): Promise<unknown> {
    return this.call<unknown>("getTransaction", [
      signature,
      { encoding: "json", maxSupportedTransactionVersion: 0, commitment: this.commitmentAtLeastConfirmed() },
    ]);
  }

  /** A recent blockhash for a transaction the caller builds. */
  async getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const r = await this.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [
      { commitment: this.commitmentAtLeastConfirmed() },
    ]);
    if (!r?.value || typeof r.value.blockhash !== "string") throw new RpcError("getLatestBlockhash", "no blockhash");
    return r.value;
  }

  /** getTransaction and getSignaturesForAddress do not accept "processed". */
  private commitmentAtLeastConfirmed(): "confirmed" | "finalized" {
    return this.opts.commitment === "finalized" ? "finalized" : "confirmed";
  }
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// Byte reader
// ---------------------------------------------------------------------------

export class DecodeError extends CodedError<"InvalidAccountData"> {
  constructor(message: string) {
    super("InvalidAccountData", message);
  }
}

class Reader {
  private pos = 0;
  private readonly view: DataView;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private need(n: number): number {
    if (this.pos + n > this.buf.length) throw new DecodeError(`truncated at byte ${this.pos}`);
    const at = this.pos;
    this.pos += n;
    return at;
  }

  u8(): number {
    return this.view.getUint8(this.need(1));
  }
  u16(): number {
    return this.view.getUint16(this.need(2), true);
  }
  u32(): number {
    return this.view.getUint32(this.need(4), true);
  }
  u64(): bigint {
    return this.view.getBigUint64(this.need(8), true);
  }
  i64(): bigint {
    return this.view.getBigInt64(this.need(8), true);
  }
  u128(): bigint {
    const lo = this.u64();
    return lo | (this.u64() << 64n);
  }
  bytes(n: number): Uint8Array {
    const at = this.need(n);
    return this.buf.subarray(at, at + n);
  }
  pubkey(): string {
    return base58Encode(this.bytes(32));
  }
  bool(): boolean {
    const b = this.u8();
    if (b > 1) throw new DecodeError(`invalid bool ${b}`);
    return b === 1;
  }
  /** Borsh Option<Pubkey>: one tag byte, then 32 bytes only when Some. */
  optionPubkey(): string | null {
    const tag = this.u8();
    if (tag === 0) return null;
    if (tag !== 1) throw new DecodeError(`invalid option tag ${tag}`);
    return this.pubkey();
  }
  /** SPL COption<Pubkey>: a u32 tag, then 32 bytes that are always present. */
  cOptionPubkey(): string | null {
    const tag = this.u32();
    const key = this.pubkey();
    if (tag === 0) return null;
    if (tag !== 1) throw new DecodeError(`invalid COption tag ${tag}`);
    return key;
  }
  get offset(): number {
    return this.pos;
  }
}

// ---------------------------------------------------------------------------
// Mints
// ---------------------------------------------------------------------------

/** Token-2022 extension type numbers (spl-token-2022 ExtensionType). */
export const EXTENSION = {
  Uninitialized: 0,
  TransferFeeConfig: 1,
  MintCloseAuthority: 3,
  ConfidentialTransferMint: 4,
  DefaultAccountState: 6,
  NonTransferable: 9,
  InterestBearingConfig: 10,
  PermanentDelegate: 12,
  TransferHook: 14,
  ConfidentialTransferFeeConfig: 16,
  MetadataPointer: 18,
  TokenMetadata: 19,
  GroupPointer: 20,
  TokenGroup: 21,
  GroupMemberPointer: 22,
  TokenGroupMember: 23,
  ScaledUiAmount: 25,
  Pausable: 26,
} as const;

const EXTENSION_NAMES = new Map<number, string>(Object.entries(EXTENSION).map(([k, v]) => [v, k]));

export function extensionName(type: number): string {
  return EXTENSION_NAMES.get(type) ?? `Extension${type}`;
}

/** Extensions a Token-2022 mint may carry: metadata only. Mirrors ALLOWED_MINT_EXTENSIONS. */
export const ALLOWED_MINT_EXTENSIONS: readonly number[] = [EXTENSION.MetadataPointer, EXTENSION.TokenMetadata];

export const MINT_BASE_LEN = 82;
/** Token-2022: extensions start after the account-length padding and one AccountType byte. */
const ACCOUNT_LEN = 165;
const ACCOUNT_TYPE_MINT = 1;

export interface MintInfo {
  program: "spl-token" | "token-2022";
  mintAuthority: string | null;
  freezeAuthority: string | null;
  supply: bigint;
  decimals: number;
  isInitialized: boolean;
  /** Token-2022 extension types, in account order. Empty for SPL Token. */
  extensions: number[];
}

/** Parses a mint account owned by SPL Token or Token-2022. */
export function parseMint(owner: string, data: Uint8Array): MintInfo {
  let program: MintInfo["program"];
  if (owner === SPL_TOKEN_PROGRAM_ID) program = "spl-token";
  else if (owner === TOKEN_2022_PROGRAM_ID) program = "token-2022";
  else throw new DecodeError(`owner ${owner} is not a token program`);

  if (data.length < MINT_BASE_LEN) throw new DecodeError("too short for a mint");
  if (program === "spl-token" && data.length !== MINT_BASE_LEN) throw new DecodeError("SPL Token mint must be 82 bytes");

  const r = new Reader(data);
  const mintAuthority = r.cOptionPubkey();
  const supply = r.u64();
  const decimals = r.u8();
  const isInitialized = r.bool();
  const freezeAuthority = r.cOptionPubkey();

  const extensions: number[] = [];
  if (data.length > MINT_BASE_LEN) {
    if (data.length <= ACCOUNT_LEN || data[ACCOUNT_LEN] !== ACCOUNT_TYPE_MINT) {
      throw new DecodeError("Token-2022 data is not a mint with extensions");
    }
    if (data.subarray(MINT_BASE_LEN, ACCOUNT_LEN).some((b) => b !== 0)) {
      throw new DecodeError("non-zero padding before extensions");
    }
    let at = ACCOUNT_LEN + 1;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    while (at + 4 <= data.length) {
      const type = view.getUint16(at, true);
      const len = view.getUint16(at + 2, true);
      if (type === EXTENSION.Uninitialized) break;
      if (at + 4 + len > data.length) throw new DecodeError(`extension ${type} overruns the account`);
      extensions.push(type);
      at += 4 + len;
    }
  }
  return { program, mintAuthority, freezeAuthority, supply, decimals, isInitialized, extensions };
}

export type MintRuleCode =
  | "MintNotFound"
  | "InvalidMint"
  | "MintIsUsdc"
  | "UnsupportedTokenProgram"
  | "MintAuthorityActive"
  | "FreezeAuthorityActive"
  | "UnsupportedTokenExtension"
  | "UnsupportedDecimals";

export type MintCheck = { ok: true; mint: MintInfo } | { ok: false; code: MintRuleCode; message: string; mint: MintInfo | null };

export interface MintRuleOptions {
  /** The cluster's USDC mint; selling it is refused. */
  usdcMint: string;
  /** Whether the deployed program was built with the token2022 feature. */
  token2022Enabled: boolean;
}

/**
 * Guard 4: the token rules, in the program's order (MintIsUsdc, then
 * check_mint: owning program, mint authority, freeze authority, extensions,
 * decimals). Never throws for a bad mint; returns the reason instead.
 */
export function checkMintRules(address: string, account: AccountData | null, opts: MintRuleOptions): MintCheck {
  const fail = (code: MintRuleCode, message: string, mint: MintInfo | null = null): MintCheck => ({
    ok: false,
    code,
    message,
    mint,
  });
  if (address === opts.usdcMint) return fail("MintIsUsdc", "the token being sold cannot be USDC");
  if (!account) return fail("MintNotFound", "no account at this address");
  if (account.owner !== SPL_TOKEN_PROGRAM_ID && account.owner !== TOKEN_2022_PROGRAM_ID) {
    return fail("UnsupportedTokenProgram", "not owned by SPL Token or Token-2022");
  }
  if (account.owner === TOKEN_2022_PROGRAM_ID && !opts.token2022Enabled) {
    return fail("UnsupportedTokenProgram", "Token-2022 mints are not enabled in this deployment");
  }
  let mint: MintInfo;
  try {
    mint = parseMint(account.owner, account.data);
  } catch (e) {
    return fail("InvalidMint", (e as Error).message);
  }
  if (!mint.isInitialized) return fail("InvalidMint", "mint is not initialized", mint);
  if (mint.mintAuthority !== null) {
    return fail("MintAuthorityActive", "mint authority must be revoked: more tokens can be minted", mint);
  }
  if (mint.freezeAuthority !== null) {
    return fail("FreezeAuthorityActive", "freeze authority must be revoked: accounts can be frozen", mint);
  }
  const bad = mint.extensions.filter((e) => !ALLOWED_MINT_EXTENSIONS.includes(e));
  if (bad.length > 0) {
    return fail("UnsupportedTokenExtension", `unsupported extension: ${bad.map(extensionName).join(", ")}`, mint);
  }
  if (mint.decimals > MAX_TOKEN_DECIMALS) {
    return fail("UnsupportedDecimals", `${mint.decimals} decimals exceeds ${MAX_TOKEN_DECIMALS}`, mint);
  }
  return { ok: true, mint };
}

// ---------------------------------------------------------------------------
// Midpoint accounts
// ---------------------------------------------------------------------------

/** Anchor account discriminator: sha256("account:<Name>")[0..8]. */
export function accountDiscriminator(name: string): Uint8Array {
  return sha256(utf8ToBytes(`account:${name}`)).subarray(0, 8);
}

export const DEAL_DISCRIMINATOR = accountDiscriminator("Deal");
export const BID_DISCRIMINATOR = accountDiscriminator("Bid");
const CONFIG_DISCRIMINATOR = accountDiscriminator("Config");

function checkDiscriminator(data: Uint8Array, expected: Uint8Array, name: string): void {
  if (data.length < 8 || !expected.every((b, i) => data[i] === b)) {
    throw new DecodeError(`not a ${name} account`);
  }
}

export const DEAL_STATUSES = ["Open", "Settled", "Cancelled"] as const;
export type DealStatus = (typeof DEAL_STATUSES)[number];

export interface DealAccount {
  version: number;
  seller: string;
  dealId: bigint;
  allowedBuyer: string | null;
  tokenMint: string;
  tokenProgram: string;
  tokenDecimals: number;
  tokenAmount: bigint;
  minProceedsUsdc: bigint;
  discountBps: number;
  createdAt: bigint;
  expiresAt: bigint;
  status: DealStatus;
  buyer: string;
  paymentUsdc: bigint;
  priceUsdE18: bigint;
  attestationDigest: Uint8Array;
  settledAt: bigint;
  bump: number;
  vaultBump: number;
}

/** Decodes a Deal account (Borsh, after the 8-byte discriminator). */
export function decodeDeal(data: Uint8Array): DealAccount {
  checkDiscriminator(data, DEAL_DISCRIMINATOR, "Deal");
  const r = new Reader(data.subarray(8));
  const version = r.u8();
  if (version !== 1) throw new DecodeError(`unsupported Deal version ${version}`);
  const seller = r.pubkey();
  const dealId = r.u64();
  const allowedBuyer = r.optionPubkey();
  const tokenMint = r.pubkey();
  const tokenProgram = r.pubkey();
  const tokenDecimals = r.u8();
  const tokenAmount = r.u64();
  const minProceedsUsdc = r.u64();
  const discountBps = r.u16();
  const createdAt = r.i64();
  const expiresAt = r.i64();
  const statusByte = r.u8();
  const status = DEAL_STATUSES[statusByte];
  if (status === undefined) throw new DecodeError(`invalid deal status ${statusByte}`);
  return {
    version,
    seller,
    dealId,
    allowedBuyer,
    tokenMint,
    tokenProgram,
    tokenDecimals,
    tokenAmount,
    minProceedsUsdc,
    discountBps,
    createdAt,
    expiresAt,
    status,
    buyer: r.pubkey(),
    paymentUsdc: r.u64(),
    priceUsdE18: r.u128(),
    attestationDigest: r.bytes(32).slice(),
    settledAt: r.i64(),
    bump: r.u8(),
    vaultBump: r.u8(),
  };
}

/**
 * A buy order: the buyer escrowed `maxPaymentUsdc` for `tokenAmount` at
 * `discountBps` off the attested price. Same layout as Deal with the sides
 * swapped (see programs/midpoint/src/state.rs).
 */
export interface BidAccount {
  version: number;
  buyer: string;
  bidId: bigint;
  allowedSeller: string | null;
  tokenMint: string;
  tokenProgram: string;
  tokenDecimals: number;
  tokenAmount: bigint;
  maxPaymentUsdc: bigint;
  discountBps: number;
  createdAt: bigint;
  expiresAt: bigint;
  status: DealStatus;
  seller: string;
  paymentUsdc: bigint;
  priceUsdE18: bigint;
  attestationDigest: Uint8Array;
  settledAt: bigint;
  bump: number;
  vaultBump: number;
}

export function decodeBid(data: Uint8Array): BidAccount {
  checkDiscriminator(data, BID_DISCRIMINATOR, "Bid");
  const r = new Reader(data.subarray(8));
  const version = r.u8();
  if (version !== 1) throw new DecodeError(`unsupported Bid version ${version}`);
  const buyer = r.pubkey();
  const bidId = r.u64();
  const allowedSeller = r.optionPubkey();
  const tokenMint = r.pubkey();
  const tokenProgram = r.pubkey();
  const tokenDecimals = r.u8();
  const tokenAmount = r.u64();
  const maxPaymentUsdc = r.u64();
  const discountBps = r.u16();
  const createdAt = r.i64();
  const expiresAt = r.i64();
  const statusByte = r.u8();
  const status = DEAL_STATUSES[statusByte];
  if (status === undefined) throw new DecodeError(`invalid bid status ${statusByte}`);
  return {
    version,
    buyer,
    bidId,
    allowedSeller,
    tokenMint,
    tokenProgram,
    tokenDecimals,
    tokenAmount,
    maxPaymentUsdc,
    discountBps,
    createdAt,
    expiresAt,
    status,
    seller: r.pubkey(),
    paymentUsdc: r.u64(),
    priceUsdE18: r.u128(),
    attestationDigest: r.bytes(32).slice(),
    settledAt: r.i64(),
    bump: r.u8(),
    vaultBump: r.u8(),
  };
}

export interface ConfigAccount {
  admin: string;
  /** The attester key before any scheduled rotation; use activeAttester() to verify signatures. */
  attester: string;
  usdcMint: string;
  paused: boolean;
  bump: number;
  // decodeConfig always sets the three fields below; they are optional only so
  // hand-built configs (tests, older callers) without a rotation still type-check.
  /** Attester key scheduled by set_config, or null when no rotation is pending. */
  pendingAttester?: string | null;
  /** Unix time from which pendingAttester is the active attester. 0 when none is pending. */
  attesterActivatesAt?: bigint;
  /** Admin proposed by set_config, who still has to call accept_admin; null when none. */
  pendingAdmin?: string | null;
}

/** Size of a Config account before migrate_config: discriminator + admin, attester, usdc_mint, paused, bump. */
export const CONFIG_V1_LEN = 8 + 32 * 3 + 1 + 1;
/** Size of a current Config account. */
export const CONFIG_LEN = CONFIG_V1_LEN + 32 + 8 + 32;

const ZERO_PUBKEY = "11111111111111111111111111111111";

/**
 * Decodes a Config account. A Config created before migrate_config is
 * CONFIG_V1_LEN bytes long and has no pending fields: it decodes with
 * nothing pending, which is what the program does once it is migrated.
 */
export function decodeConfig(data: Uint8Array): Required<ConfigAccount> {
  checkDiscriminator(data, CONFIG_DISCRIMINATOR, "Config");
  const r = new Reader(data.subarray(8));
  const base = { admin: r.pubkey(), attester: r.pubkey(), usdcMint: r.pubkey(), paused: r.bool(), bump: r.u8() };
  if (data.length < CONFIG_LEN) {
    return { ...base, pendingAttester: null, attesterActivatesAt: 0n, pendingAdmin: null };
  }
  const nonZero = (key: string): string | null => (key === ZERO_PUBKEY ? null : key);
  const pendingAttester = nonZero(r.pubkey());
  const attesterActivatesAt = r.i64();
  return { ...base, pendingAttester, attesterActivatesAt, pendingAdmin: nonZero(r.pubkey()) };
}

/**
 * The attester whose signature take and fill_bid accept at `nowSecs` (the
 * on-chain clock): the scheduled key once its activation time has come,
 * the current one before. Mirrors Config::active_attester in state.rs.
 */
export function activeAttester(config: ConfigAccount, nowSecs: bigint | number): string {
  const pending = config.pendingAttester ?? null;
  if (pending !== null && BigInt(nowSecs) >= (config.attesterActivatesAt ?? 0n)) return pending;
  return config.attester;
}
