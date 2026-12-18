/**
 * App Namespace client (`@sierpinskichain/sdk/app-state`).
 *
 * Typed surface over the `app*` RPCs plus the S3 grant helpers. Reads accept an
 * optional wallet session (S6) so an app can list/get without prompting the
 * wallet on every call; writes always need a per-call signature.
 */
import { SierpinskiClient } from "./client.js";
import type { SierpinskiClientConfig } from "./types.js";
import {
  appGrantCommitmentHex,
  bytesToHex,
  hexToBytes,
  openAppGrant,
  sealAppGrant,
} from "./app-grant.js";
import type { AppGrantBinding, AppGrantOpening } from "./app-grant.js";

export interface AppStateClientConfig extends SierpinskiClientConfig {
  /** Read calls carry this `min_height` unless overridden. */
  defaultMinHeight?: number;
}

export type AppRole = "reader" | "writer" | "admin";

/** Wallet-signed read session fields (see `createSessionStatement`). */
export interface AppSession {
  pubkeyHex: string;
  signatureHex: string;
  expiryMs: number | bigint;
  nonce: number | bigint;
  alg?: number;
  sigVersion?: number;
}

export interface AppEntry {
  /** Raw key as returned by the node: a UTF-8 string normally, or hex when `keyEncoding` is `"hex"`. */
  key: string;
  /** Key bytes. Use these for hashing/roots; `key` may be hex for reserved rows. */
  keyBytes: Uint8Array;
  keyEncoding: "utf8" | "hex";
  value: Uint8Array;
  hex: string;
}

export interface AppCreateResult {
  status: string;
  namespaceId: bigint;
  appId: string;
  schemaVersion: number;
  height: number;
}

export interface AppPutResult {
  status: string;
  namespaceId: bigint;
  key: string;
  opId: string;
  chunks: number;
  bytes: number;
  height: number;
}

export interface AppRootResult {
  namespaceId: bigint;
  rootHex: string;
  keyVersion: number;
}

export interface AppMutationResult {
  status: string;
  namespaceId: bigint;
  member?: string;
  role?: AppRole;
  keyVersion?: number;
  height: number;
}

/** Result of `appFreeze` / `appUnfreeze` / `appRetire`. */
export interface AppFlagResult {
  status: string;
  namespaceId: bigint;
  /** Present on freeze/unfreeze responses. */
  frozen?: boolean;
  /** Present on a retire response. */
  retired?: boolean;
  height: number;
}

/**
 * One wallet-signed op proof, submitted alongside a write (P23-T58).
 * The signature covers the `preimage` returned by {@link AppStateClient.prepare}.
 */
export interface StateOpProofInput {
  /** Public key hex (Ed25519 32 bytes, or ML-DSA-87 depending on `alg`). */
  pubkey: string;
  /** Signature hex over the prepared preimage. */
  signature: string;
  /** The `nonce` from the matching prepared op. */
  nonce: number | bigint;
  /** 1 = Ed25519, 2 = ML-DSA-87. Omitted lets the node infer from key size. */
  alg?: number;
  sigVersion?: number;
}

/** One wire op the node will emit, with the exact bytes a wallet must sign. */
export interface PreparedOp {
  index: number;
  opType: number;
  /** BLAKE3 of the wire op bytes, hex. */
  opHash: string;
  nonce: bigint;
  /** Sign this string; put the signature in a {@link StateOpProofInput}. */
  preimage: string;
}

export interface PreparedBatch {
  op: AppWriteOp;
  /** Principal derived from the write `address`. */
  principal: bigint;
  /** Number of wire ops (one per chunk for large `appPut` values). */
  count: number;
  ops: PreparedOp[];
}

export type AppWriteOp =
  | "appCreate"
  | "appPut"
  | "appGrant"
  | "appRevoke"
  | "appFreeze"
  | "appUnfreeze"
  | "appRetire";

/** Params for {@link AppStateClient.prepare}; mirrors the matching write call. */
export type PrepareParams =
  | {
      op: "appPut";
      namespaceId: bigint | number;
      key: string;
      address: string;
      value: Uint8Array | string;
      encoding?: "utf8" | "hex";
      opId?: Uint8Array;
      nonce: number | bigint;
    }
  | {
      op: "appCreate";
      appId: string;
      address: string;
      schemaVersion?: number;
      nonce: number | bigint;
    }
  | {
      op: "appGrant";
      namespaceId: bigint | number;
      address: string;
      member: string;
      role: AppRole;
      keyVersion?: number;
      commitment?: string;
      nonce: number | bigint;
    }
  | {
      op: "appRevoke";
      namespaceId: bigint | number;
      address: string;
      member: string;
      nonce: number | bigint;
    }
  | {
      op: "appFreeze" | "appUnfreeze" | "appRetire";
      namespaceId: bigint | number;
      address: string;
      nonce: number | bigint;
    };

const CHAIN_ID_SEPARATOR = "|";
const SESSION_DOMAIN = "spc-caller-session-v1";

/**
 * The exact statement a wallet signs for read-only access:
 * `spc-caller-session-v1|chain|address|expiry_ms|nonce`.
 */
export function createSessionStatement(
  chainId: string | number | bigint,
  address: string,
  expiryMs: number | bigint,
  nonce: number | bigint,
): string {
  return [SESSION_DOMAIN, String(chainId), address, String(expiryMs), String(nonce)].join(
    CHAIN_ID_SEPARATOR,
  );
}

function toWireInteger(value: bigint | number, field: string): string {
  if (typeof value === "bigint") {
    if (value < 0n) throw new Error(`${field} must be non-negative`);
    return value.toString();
  }
  if (!Number.isInteger(value) || value < 0) throw new Error(`${field} must be a non-negative integer`);
  return String(value);
}

function sessionParams(session?: AppSession): Record<string, unknown> {
  if (!session) return {};
  const out: Record<string, unknown> = {
    caller_session_pubkey: session.pubkeyHex,
    caller_session_signature: session.signatureHex,
    caller_session_expiry: toWireInteger(session.expiryMs, "expiryMs"),
    caller_session_nonce: toWireInteger(session.nonce, "nonce"),
  };
  if (session.alg !== undefined) out.caller_session_alg = session.alg;
  if (session.sigVersion !== undefined) out.caller_session_sig_version = session.sigVersion;
  return out;
}

function asBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  if (typeof value === "string" && value.length > 0) {
    try {
      return BigInt(value);
    } catch {
      return 0n;
    }
  }
  return 0n;
}

function asNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string") {
    const n = Number.parseInt(value, 10);
    if (!Number.isNaN(n)) return n;
  }
  return 0;
}

/** Map camelCase prepare params to the wire shape `buildAppBatch` reads. */
function prepareWireParams(params: PrepareParams): Record<string, unknown> {
  const nonce = toWireInteger(params.nonce, "nonce");
  switch (params.op) {
    case "appCreate":
      return {
        op: params.op,
        app_id: params.appId,
        address: params.address,
        schema_version: params.schemaVersion ?? 1,
        nonce,
      };
    case "appPut": {
      const encoded = encodePutValue(params.value, params.encoding);
      return {
        op: params.op,
        namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
        key: params.key,
        address: params.address,
        value: encoded.value,
        encoding: encoded.encoding,
        ...(params.opId !== undefined ? { op_id: bytesToHex(params.opId) } : {}),
        nonce,
      };
    }
    case "appGrant":
      return {
        op: params.op,
        namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
        address: params.address,
        member: params.member,
        role: params.role,
        key_version: params.keyVersion ?? 1,
        commitment: params.commitment,
        nonce,
      };
    case "appRevoke":
      return {
        op: params.op,
        namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
        address: params.address,
        member: params.member,
        nonce,
      };
    case "appFreeze":
    case "appUnfreeze":
    case "appRetire":
      return {
        op: params.op,
        namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
        address: params.address,
        nonce,
      };
  }
}

/** A fresh 16-byte `op_id`; reuse it across retries. */
export function newOpId(): Uint8Array {
  const out = new Uint8Array(16);
  crypto.getRandomValues(out);
  return out;
}

/** Normalise a put payload to the wire `{ value, encoding }` pair. */
function encodePutValue(
  value: Uint8Array | string,
  encoding?: "utf8" | "hex",
): { value: string; encoding: "utf8" | "hex" } {
  if (typeof value === "string") {
    return encoding === "hex" ? { value, encoding: "hex" } : { value, encoding: "utf8" };
  }
  return { value: bytesToHex(value), encoding: "hex" };
}

/** Map signed proofs to the wire shape the node verifies (`sig_version` snake_case). */
function proofsParams(proofs?: StateOpProofInput[]): Record<string, unknown> {
  if (!proofs || proofs.length === 0) return {};
  return {
    proofs: proofs.map((p) => ({
      pubkey: p.pubkey,
      signature: p.signature,
      nonce: toWireInteger(p.nonce, "nonce"),
      ...(p.alg !== undefined ? { alg: p.alg } : {}),
      ...(p.sigVersion !== undefined ? { sig_version: p.sigVersion } : {}),
    })),
  };
}

/**
 * Submit with retries, re-running the *same* closure so the caller's `opId`
 * (built once, outside the closure) is reused and the server dedupes the retry.
 */
export async function submitWithRetry<T>(
  submit: () => Promise<T>,
  attempts = 3,
  delayMs = 250,
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < Math.max(1, attempts); i += 1) {
    try {
      return await submit();
    } catch (err) {
      lastError = err;
      if (i + 1 < attempts && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError;
}

export class AppStateClient {
  readonly #sdk: SierpinskiClient;
  readonly #defaultMinHeight?: number;

  constructor(config: AppStateClientConfig) {
    this.#sdk = new SierpinskiClient(config);
    this.#defaultMinHeight = config.defaultMinHeight;
  }

  /**
   * Build the exact wire ops for a write and return the preimage a wallet signs
   * for each one (P23-T58). The same `op` and params must be passed to the write
   * call together with the resulting {@link StateOpProofInput}s.
   */
  async prepare(params: PrepareParams): Promise<PreparedBatch> {
    const raw = await this.#sdk.rpc<Record<string, unknown>>("appPrepare", prepareWireParams(params));
    const items = Array.isArray(raw.ops) ? raw.ops : [];
    return {
      op: String(raw.op ?? params.op) as AppWriteOp,
      principal: asBigInt(raw.principal),
      count: asNumber(raw.count),
      ops: items.map((item, i) => {
        const obj = item as Record<string, unknown>;
        return {
          index: obj.index === undefined ? i : asNumber(obj.index),
          opType: asNumber(obj.op_type),
          opHash: String(obj.op_hash ?? ""),
          nonce: asBigInt(obj.nonce),
          preimage: String(obj.preimage ?? ""),
        };
      }),
    };
  }

  createApp(params: {
    appId: string;
    address: string;
    schemaVersion?: number;
    session?: AppSession;
    /** Signed op proofs from {@link prepare}; required for wallet-authenticated writes. */
    proofs?: StateOpProofInput[];
  }): Promise<AppCreateResult> {
    const raw = this.#sdk.rpc<Record<string, unknown>>("appCreate", {
      app_id: params.appId,
      address: params.address,
      schema_version: params.schemaVersion ?? 1,
      ...sessionParams(params.session),
      ...proofsParams(params.proofs),
    });
    return raw.then((r) => ({
      status: String(r.status ?? ""),
      namespaceId: asBigInt(r.namespace_id),
      appId: String(r.app_id ?? params.appId),
      schemaVersion: asNumber(r.schema_version),
      height: asNumber(r.height),
    }));
  }

  async get(params: {
    namespaceId: bigint | number;
    key: string;
    address: string;
    minHeight?: number;
    session?: AppSession;
  }): Promise<AppEntry> {
    const raw = await this.#sdk.rpc<Record<string, unknown>>("appGet", {
      namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
      key: params.key,
      address: params.address,
      min_height: params.minHeight ?? this.#defaultMinHeight,
      ...sessionParams(params.session),
    });
    const hex = String(raw.value ?? "");
    return {
      key: params.key,
      keyBytes: new TextEncoder().encode(params.key),
      keyEncoding: "utf8",
      value: hexToBytes(hex),
      hex,
    };
  }

  async list(params: {
    namespaceId: bigint | number;
    address: string;
    prefix?: string;
    offset?: number;
    limit?: number;
    /** Include the internal `0x00…` rows (chunk staging, key version). Replicas need them to reproduce the root. */
    includeReserved?: boolean;
    minHeight?: number;
    session?: AppSession;
  }): Promise<{ total: number; items: AppEntry[] }> {
    const raw = await this.#sdk.rpc<Record<string, unknown>>("appList", {
      namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
      address: params.address,
      prefix: params.prefix,
      offset: params.offset,
      limit: params.limit,
      include_reserved: params.includeReserved,
      min_height: params.minHeight ?? this.#defaultMinHeight,
      ...sessionParams(params.session),
    });
    const items = Array.isArray(raw.items) ? raw.items : [];
    return {
      total: asNumber(raw.total),
      items: items.map((item) => {
        const obj = item as Record<string, unknown>;
        const hex = String(obj.value ?? "");
        const keyHex = typeof obj.key_hex === "string" ? obj.key_hex : undefined;
        return {
          key: keyHex ?? String(obj.key ?? ""),
          keyBytes: keyHex !== undefined ? hexToBytes(keyHex) : new TextEncoder().encode(String(obj.key ?? "")),
          keyEncoding: keyHex !== undefined ? ("hex" as const) : ("utf8" as const),
          value: hexToBytes(hex),
          hex,
        };
      }),
    };
  }

  async put(params: {
    namespaceId: bigint | number;
    key: string;
    address: string;
    value: Uint8Array | string;
    /** For a string value: "utf8" (default) or "hex" (already encoded). */
    encoding?: "utf8" | "hex";
    opId?: Uint8Array;
    session?: AppSession;
    /** One proof per emitted op (chunked puts emit several). */
    proofs?: StateOpProofInput[];
  }): Promise<AppPutResult> {
    const encoded = encodePutValue(params.value, params.encoding);

    const opId =
      params.opId !== undefined
        ? bytesToHex(params.opId)
        : undefined;

    const raw = await this.#sdk.rpc<Record<string, unknown>>("appPut", {
      namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
      key: params.key,
      address: params.address,
      value: encoded.value,
      encoding: encoded.encoding,
      op_id: opId,
      ...sessionParams(params.session),
      ...proofsParams(params.proofs),
    });
    return {
      status: String(raw.status ?? ""),
      namespaceId: asBigInt(raw.namespace_id),
      key: String(raw.key ?? params.key),
      opId: String(raw.op_id ?? ""),
      chunks: asNumber(raw.chunks),
      bytes: asNumber(raw.bytes),
      height: asNumber(raw.height),
    };
  }

  /** Current node height (used by replicas to respect `min_height`). */
  height(): Promise<number> {
    return this.#sdk.blockNumber();
  }

  /**
   * Subscribe to committed-block events. Useful as a replica sync trigger; the
   * block payload is only a wake-up signal.
   */
  subscribeBlocks(handler: (event: unknown) => void): () => void {
    return this.#sdk.subscribe("blocks", handler as (event: unknown) => void);
  }

  /**
   * Wait until the node reports at least `minHeight`. Polls with backoff; the
   * A5 contract also makes the read itself fail fast if the node regresses.
   */
  async waitForHeight(minHeight: number, timeoutMs = 120_000, pollMs = 500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let delay = pollMs;
    while (true) {
      const current = await this.height();
      if (current >= minHeight) return;
      if (Date.now() >= deadline) {
        throw new Error(`node did not reach height ${minHeight} (last ${current})`);
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(Math.round(delay * 1.5), 4_000);
    }
  }

  async root(namespaceId: bigint | number): Promise<AppRootResult> {
    const raw = await this.#sdk.rpc<Record<string, unknown>>("appRoot", {
      namespace_id: toWireInteger(namespaceId, "namespaceId"),
    });
    return {
      namespaceId: asBigInt(raw.namespace_id),
      rootHex: String(raw.root ?? ""),
      keyVersion: asNumber(raw.key_version),
    };
  }

  async grant(params: {
    namespaceId: bigint | number;
    address: string;
    member: string;
    role: AppRole;
    keyVersion?: number;
    /** 32-byte commitment hex from {@link appGrantCommitmentHex}. */
    commitment?: string;
    session?: AppSession;
    proofs?: StateOpProofInput[];
  }): Promise<AppMutationResult> {
    const raw = await this.#sdk.rpc<Record<string, unknown>>("appGrant", {
      namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
      address: params.address,
      member: params.member,
      role: params.role,
      key_version: params.keyVersion ?? 1,
      commitment: params.commitment,
      ...sessionParams(params.session),
      ...proofsParams(params.proofs),
    });
    return {
      status: String(raw.status ?? ""),
      namespaceId: asBigInt(raw.namespace_id),
      member: raw.member === undefined ? undefined : String(raw.member),
      role: raw.role === undefined ? undefined : (String(raw.role) as AppRole),
      keyVersion: raw.key_version === undefined ? undefined : asNumber(raw.key_version),
      height: asNumber(raw.height),
    };
  }

  async revoke(params: {
    namespaceId: bigint | number;
    address: string;
    member: string;
    session?: AppSession;
    proofs?: StateOpProofInput[];
  }): Promise<AppMutationResult> {
    const raw = await this.#sdk.rpc<Record<string, unknown>>("appRevoke", {
      namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
      address: params.address,
      member: params.member,
      ...sessionParams(params.session),
      ...proofsParams(params.proofs),
    });
    return {
      status: String(raw.status ?? ""),
      namespaceId: asBigInt(raw.namespace_id),
      member: raw.member === undefined ? undefined : String(raw.member),
      height: asNumber(raw.height),
    };
  }

  /**
   * Owner-only freeze switch. Reads keep working; every write is rejected
   * until {@link unfreeze}.
   */
  freeze(params: {
    namespaceId: bigint | number;
    address: string;
    proofs?: StateOpProofInput[];
  }): Promise<AppFlagResult> {
    return this.#flag("appFreeze", params);
  }

  /** Owner-only thaw of a frozen namespace. */
  unfreeze(params: {
    namespaceId: bigint | number;
    address: string;
    proofs?: StateOpProofInput[];
  }): Promise<AppFlagResult> {
    return this.#flag("appUnfreeze", params);
  }

  /**
   * Owner-only and permanent. The namespace stays readable but can never
   * accept another mutation.
   */
  retire(params: {
    namespaceId: bigint | number;
    address: string;
    proofs?: StateOpProofInput[];
  }): Promise<AppFlagResult> {
    return this.#flag("appRetire", params);
  }

  async #flag(
    op: "appFreeze" | "appUnfreeze" | "appRetire",
    params: {
      namespaceId: bigint | number;
      address: string;
      proofs?: StateOpProofInput[];
    },
  ): Promise<AppFlagResult> {
    const raw = await this.#sdk.rpc<Record<string, unknown>>(op, {
      namespace_id: toWireInteger(params.namespaceId, "namespaceId"),
      address: params.address,
      ...proofsParams(params.proofs),
    });
    return {
      status: String(raw.status ?? ""),
      namespaceId: asBigInt(raw.namespace_id),
      frozen: raw.frozen === undefined ? undefined : raw.frozen === true,
      retired: raw.retired === undefined ? undefined : raw.retired === true,
      height: asNumber(raw.height),
    };
  }

  /** Seal an app key for a member and return `{ envelope, commitment }`. */
  sealGrant(
    appKey: Uint8Array,
    recipientKemPublicKey: Uint8Array,
    binding: AppGrantBinding,
  ): Promise<{ envelope: Uint8Array; commitment: string }> {
    return sealAppGrant(appKey, recipientKemPublicKey, binding).then((envelope) => ({
      envelope,
      commitment: appGrantCommitmentHex(envelope),
    }));
  }

  /** Open a grant envelope with the member's ML-KEM-768 secret key. */
  openGrant(recipientSecretKey: Uint8Array, envelope: Uint8Array): Promise<AppGrantOpening> {
    return openAppGrant(recipientSecretKey, envelope);
  }
}

export { appGrantCommitmentHex, bytesToHex, hexToBytes, sealAppGrant, openAppGrant };
export type { AppGrantBinding, AppGrantOpening };
