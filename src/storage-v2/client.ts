/**
 * Storage v2 high-level client.
 *
 * Wraps the node's json-rpc storage-v2 methods through the existing
 * {@link SierpinskiClient}:
 *
 * - `storagePut`      `{ id, shards: [{ index, data_b64 }], k, p }`
 * - `storageGet`      `{ id, shard?, range? }`
 * - `storageStat`     `{ id }`
 * - `storageDelete`   `{ id }`
 * - `storageQuota`    `{}`
 * - `storageProviders` `{}`
 *
 * `put` adds client-side behaviour the node does not: content addressing
 * (`blake3`), optional client-key sealing (AES-256-GCM + HKDF), and the
 * erasure split for large objects (k=8, p=3, degraded to the active provider
 * count on small clusters). `get` re-hashes the returned bytes against `id`
 * before trusting or decrypting them.
 */
import {
  RpcHttpError,
  RpcNetworkError,
  RpcResponseError,
  SierpinskiClient,
} from "../client.js";
import type { SierpinskiClientConfig } from "../types.js";
import { decryptObject, encryptObject, looksLikeObjectEnvelope } from "./crypto.js";
import {
  decodeObject,
  encodeObject,
  type IndexedShard,
} from "./erasure.js";
import { defaultK, objectId, placementFor, shardId } from "./placement.js";

/** Threshold at or below which an object is stored whole (replicated). */
export const WHOLE_OBJECT_MAX_BYTES = 1024 * 1024;

/** Erasure defaults for large objects (any 8 of 11 reconstruct). */
export const DEFAULT_ERASURE_K = 8;
export const DEFAULT_ERASURE_P = 3;

export type StorageV2ErrorCode =
  | "NotFound"
  | "Unavailable"
  | "QuotaExceeded"
  | "IntegrityFailed"
  | "AuthRequired"
  | "RpcError"
  | "BadRequest";

export class StorageV2Error extends Error {
  readonly code: StorageV2ErrorCode;
  readonly cause?: unknown;

  constructor(code: StorageV2ErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "StorageV2Error";
    this.code = code;
    this.cause = cause;
  }
}

export interface StorageV2PutOptions {
  /** `"public"` stores plain bytes (id = blake3(bytes)); `"client-key"` seals first. Default `"public"`. */
  mode?: "public" | "client-key";
  /** Master key for `client-key` mode (any length; HKDF accepts it as IKM). Required for `client-key`. */
  key?: Uint8Array;
  /** Data-shard count override (erasure split only). */
  k?: number;
  /** Parity-shard count override (erasure split only). */
  p?: number;
  /** Keep replicating past the default epoch TTL. */
  pin?: boolean;
  /** Optional metadata forwarded to the node. */
  name?: string;
  mime?: string;
}

export interface StorageRef {
  /** Content-addressed object id (blake3 hex of the stored bytes). */
  id: string;
  /** Stored byte length (ciphertext length in `client-key` mode). */
  size: number;
  /** Data shard count. */
  k: number;
  /** Parity shard count. */
  p: number;
  /** Total shard count (`k + p`, or `k` for a whole object). */
  n: number;
  /** Shard index → holder node ids. */
  holders: Record<number, number[]>;
  /** Whether the object is pinned. */
  pinned: boolean;
  /** Object mode the client used to store the bytes. */
  mode: "public" | "client-key";
  /** Original plaintext byte length (equals `size` in `public` mode). */
  originalSize: number;
}

export interface StorageV2Head {
  id: string;
  size: number;
  k: number;
  p: number;
  n: number;
  holders: Record<number, number[]>;
  pinned: boolean;
  status: string;
  createdEpoch: number;
}

export interface StorageV2Quota {
  usedBytes: number;
  limitBytes: number;
  objects: number;
  limitObjects: number;
}

export interface StorageV2Provider {
  nodeId: number;
  capacityBytes: number;
  usedBytes: number;
  /** Placement weight, as reported by the node. */
  weight: number;
  status: string;
}

/** Parse `holders` from `{ "<index>": [nodeIds] }` or `[[nodeIds], ...]` into `Record<number, number[]>`. */
export function parseHolders(raw: unknown): Record<number, number[]> {
  const out: Record<number, number[]> = {};
  if (Array.isArray(raw)) {
    raw.forEach((entry, index) => {
      if (Array.isArray(entry)) {
        out[index] = entry.map((v) => toInt(v));
      } else if (entry && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        if (Array.isArray(obj.node_ids)) {
          out[index] = obj.node_ids.map((v) => toInt(v));
        } else if (Array.isArray(obj.nodeIds)) {
          out[index] = obj.nodeIds.map((v) => toInt(v));
        }
      }
    });
    return out;
  }
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const index = Number.parseInt(key, 10);
      if (Number.isNaN(index) || !Array.isArray(value)) continue;
      out[index] = value.map((v) => toInt(v));
    }
  }
  return out;
}

function toInt(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.length > 0) {
    const n = Number.parseInt(value, 10);
    if (!Number.isNaN(n)) return n;
  }
  if (typeof value === "bigint") return Number(value);
  return fallback;
}

function toNum(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0) {
    const n = Number(value);
    if (!Number.isNaN(n)) return n;
  }
  return fallback;
}

function toBytes(value: Uint8Array | ArrayBuffer | ArrayLike<number>): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return Uint8Array.from(value);
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += String.fromCharCode(b);
  if (typeof btoa === "function") return btoa(out);
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  throw new Error("base64 encoding unavailable");
}

function base64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  if (typeof atob === "function") {
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(base64, "base64"));
  throw new Error("base64 decoding unavailable");
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
  }
  if (typeof error === "string") return error;
  return String(error);
}

/** Map a thrown RPC/transport error to a typed {@link StorageV2Error} (heuristic). */
export function mapStorageError(error: unknown): StorageV2Error {
  if (error instanceof StorageV2Error) return error;
  const message = messageOf(error);
  const path = error instanceof Error ? error.message : "";
  const haystack = `${path} ${message}`.toLowerCase();

  const make = (code: StorageV2ErrorCode) =>
    new StorageV2Error(code, message, error);

  if (/not[ _-]?found/.test(haystack)) return make("NotFound");
  if (/quota|limit|too large|insufficient storage|payload too/.test(haystack)) {
    return make("QuotaExceeded");
  }
  if (/auth|session|caller|unauthori[sz]ed|forbidden|permission/.test(haystack)) {
    return make("AuthRequired");
  }
  if (/hash|integrity|corrupt|mismatch|checksum|digest/.test(haystack)) {
    return make("IntegrityFailed");
  }
  if (/bad request|invalid|malformed|missing (?:field|param)/.test(haystack)) {
    return make("BadRequest");
  }
  if (error instanceof RpcHttpError) {
    if (error.status === 401 || error.status === 403) return make("AuthRequired");
    if (error.status === 404) return make("NotFound");
    if (error.status === 503 || error.status === 429) return make("Unavailable");
    return make("RpcError");
  }
  if (error instanceof RpcNetworkError) return make("Unavailable");
  if (error instanceof RpcResponseError) return make("RpcError");
  return make("RpcError");
}

interface ShardWire {
  index: number;
  data_b64: string;
}

interface PutWireResult {
  accepted?: unknown;
  id?: unknown;
  bytes?: unknown;
  holders?: unknown;
  k?: unknown;
  p?: unknown;
  n?: unknown;
  pinned?: unknown;
}

interface GetWireResult {
  accepted?: unknown;
  id?: unknown;
  payload_base64?: unknown;
}

interface StatWireResult {
  id?: unknown;
  size?: unknown;
  k?: unknown;
  p?: unknown;
  n?: unknown;
  holders?: unknown;
  pinned?: unknown;
  status?: unknown;
  created_epoch?: unknown;
}

interface QuotaWireResult {
  used_bytes?: unknown;
  limit_bytes?: unknown;
  objects?: unknown;
  limit_objects?: unknown;
}

interface ProvidersWireResult {
  providers?: unknown;
}

export class StorageV2 {
  readonly #sdk: SierpinskiClient;

  /** Accepts the same config as {@link SierpinskiClient} (or an existing client). */
  constructor(config: SierpinskiClientConfig | SierpinskiClient) {
    this.#sdk =
      config instanceof SierpinskiClient ? config : new SierpinskiClient(config);
  }

  /** Underlying JSON-RPC client. */
  get client(): SierpinskiClient {
    return this.#sdk;
  }

  /**
   * Store `bytes`. In `public` mode the id is `blake3(bytes)`; in `client-key`
   * mode `bytes` are sealed first (requires `key`) and the id is the blake3 of
   * the ciphertext.
   *
   * Objects at or below 1 MiB are stored whole (`k=1, p=0`, one shard); larger
   * objects are erasure-coded with `k=8, p=3`, degraded to the active provider
   * count when the cluster is smaller.
   */
  async put(
    bytes: Uint8Array,
    opts: StorageV2PutOptions = {},
  ): Promise<StorageRef> {
    const mode = opts.mode ?? "public";
    const input = toBytes(bytes);
    let stored: Uint8Array;
    if (mode === "client-key") {
      if (!opts.key) {
        throw new StorageV2Error("BadRequest", "client-key mode requires opts.key");
      }
      if (opts.key.length < 1) {
        throw new StorageV2Error("BadRequest", "opts.key must not be empty");
      }
      stored = (await encryptObject(input, opts.key)).ciphertext;
    } else if (mode === "public") {
      stored = input;
    } else {
      throw new StorageV2Error("BadRequest", `unknown storage mode: ${String(mode)}`);
    }

    const id = objectId(stored);
    const useErasure = stored.length > WHOLE_OBJECT_MAX_BYTES;
    let k: number;
    let p: number;
    if (!useErasure) {
      k = 1;
      p = 0;
    } else {
      k = opts.k ?? DEFAULT_ERASURE_K;
      p = opts.p ?? DEFAULT_ERASURE_P;
      if (k < 1) throw new StorageV2Error("BadRequest", "k must be >= 1");
      if (p < 0) throw new StorageV2Error("BadRequest", "p must be >= 0");
      try {
        const providers = await this.providers();
        const n = k + p;
        if (providers.length > 0 && n > providers.length) {
          const degradedN = providers.length;
          k = Math.max(1, degradedN - 1);
          p = 1;
        }
      } catch {
        // Cannot learn the provider count: fall through and let storagePut
        // accept or reject the requested k/p.
      }
    }

    let shardBytes: Uint8Array[];
    if (useErasure) {
      shardBytes = encodeObject(stored, k, p).shards;
    } else {
      shardBytes = [stored];
    }
    const wireShards: ShardWire[] = shardBytes.map((data, index) => ({
      index,
      data_b64: bytesToBase64(data),
    }));

    const params: Record<string, unknown> = {
      id,
      shards: wireShards,
      k,
      p,
    };
    if (opts.pin !== undefined) params.pin = opts.pin;
    if (opts.name !== undefined) params.name = opts.name;
    if (opts.mime !== undefined) params.mime = opts.mime;

    let raw: PutWireResult;
    try {
      raw = await this.#sdk.rpc<PutWireResult>("storagePut", params);
    } catch (error) {
      throw mapStorageError(error);
    }

    const resultK = toInt(raw.k, k);
    const resultP = toInt(raw.p, p);
    const resultN = toInt(raw.n, resultK + resultP);
    return {
      id: typeof raw.id === "string" && raw.id ? raw.id : id,
      size: toInt(raw.bytes, stored.length),
      k: resultK,
      p: resultP,
      n: resultN,
      holders: parseHolders(raw.holders),
      pinned: raw.pinned === true || opts.pin === true,
      mode,
      originalSize: input.length,
    };
  }

  /**
   * Fetch the whole object by `id`, verify `blake3(bytes) === id`, and decrypt
   * when `key` is given (or when the bytes carry a client-key envelope and a
   * key is supplied). Throws {@link StorageV2Error} `IntegrityFailed` on a hash
   * mismatch and `AuthRequired`/`NotFound`/... on wire errors.
   */
  async get(id: string, opts: { key?: Uint8Array } = {}): Promise<Uint8Array> {
    let raw: GetWireResult;
    try {
      raw = await this.#sdk.rpc<GetWireResult>("storageGet", { id });
    } catch (error) {
      throw mapStorageError(error);
    }
    const payload = base64ToBytes(String(raw.payload_base64 ?? ""));
    const actualId = objectId(payload);
    if (actualId !== id) {
      throw new StorageV2Error(
        "IntegrityFailed",
        `object id mismatch: expected ${id}, got ${actualId}`,
      );
    }
    if (opts.key) {
      if (looksLikeObjectEnvelope(payload)) {
        try {
          return await decryptObject(payload, opts.key);
        } catch (error) {
          throw new StorageV2Error("IntegrityFailed", messageOf(error), error);
        }
      }
      // Not an envelope: treat as plain bytes (public object fetched with a
      // key option should not silently decrypt garbage).
      return payload;
    }
    return payload;
  }

  /** Fetch object metadata via `storageStat`. */
  async head(id: string): Promise<StorageV2Head> {
    let raw: StatWireResult;
    try {
      raw = await this.#sdk.rpc<StatWireResult>("storageStat", { id });
    } catch (error) {
      throw mapStorageError(error);
    }
    return {
      id: typeof raw.id === "string" && raw.id ? raw.id : id,
      size: toInt(raw.size),
      k: toInt(raw.k),
      p: toInt(raw.p),
      n: toInt(raw.n, toInt(raw.k) + toInt(raw.p)),
      holders: parseHolders(raw.holders),
      pinned: raw.pinned === true,
      status: typeof raw.status === "string" ? raw.status : "",
      createdEpoch: toInt(raw.created_epoch),
    };
  }

  /** Delete an object (unpin + drop owner record) via `storageDelete`. */
  async delete(id: string): Promise<{ id: string; deleted: boolean }> {
    let raw: { accepted?: unknown; id?: unknown; deleted?: unknown };
    try {
      raw = await this.#sdk.rpc("storageDelete", { id });
    } catch (error) {
      throw mapStorageError(error);
    }
    return {
      id: typeof raw.id === "string" && raw.id ? raw.id : id,
      deleted: raw.deleted === true || raw.accepted === true,
    };
  }

  /**
   * Pin an object (`storagePin`): a pinned object is never tiered out / GC-eligible.
   * Only the recorded owner (when the object has one) may change the pin.
   */
  async pin(id: string): Promise<{ id: string; pinned: boolean }> {
    return this.#setPin("storagePin", id);
  }

  /** Unpin an object (`storageUnpin`): it becomes GC-eligible again. */
  async unpin(id: string): Promise<{ id: string; pinned: boolean }> {
    return this.#setPin("storageUnpin", id);
  }

  async #setPin(method: "storagePin" | "storageUnpin", id: string): Promise<{ id: string; pinned: boolean }> {
    let raw: { accepted?: unknown; id?: unknown; pinned?: unknown };
    try {
      raw = await this.#sdk.rpc(method, { id });
    } catch (error) {
      throw mapStorageError(error);
    }
    return {
      id: typeof raw.id === "string" && raw.id ? raw.id : id,
      pinned: raw.pinned === true,
    };
  }

  /** Caller's quota via `storageQuota`. */
  async quota(): Promise<StorageV2Quota> {
    let raw: QuotaWireResult;
    try {
      raw = await this.#sdk.rpc<QuotaWireResult>("storageQuota", {});
    } catch (error) {
      throw mapStorageError(error);
    }
    return {
      usedBytes: toInt(raw.used_bytes),
      limitBytes: toInt(raw.limit_bytes),
      objects: toInt(raw.objects),
      limitObjects: toInt(raw.limit_objects),
    };
  }

  /** Active storage provider set via `storageProviders`. */
  async providers(): Promise<StorageV2Provider[]> {
    let raw: ProvidersWireResult;
    try {
      raw = await this.#sdk.rpc<ProvidersWireResult>("storageProviders", {});
    } catch (error) {
      throw mapStorageError(error);
    }
    if (!Array.isArray(raw.providers)) return [];
    return raw.providers.map((entry) => {
      const p = (entry ?? {}) as Record<string, unknown>;
      return {
        nodeId: toInt(p.node_id ?? p.nodeId),
        capacityBytes: toNum(p.capacity_bytes ?? p.capacityBytes),
        usedBytes: toNum(p.used_bytes ?? p.usedBytes),
        weight: toNum(p.weight, 1),
        status: typeof p.status === "string" ? p.status : "",
      };
    });
  }

  /**
   * Client-side placement verification: compute the expected holders for `id`
   * (whole object, `k = defaultK`) or for a shard of it and compare against
   * `expected` from a write/stat response.
   */
  placementFor(id: string, providers: readonly StorageV2Provider[], k = defaultK): number[] {
    return placementFor(
      id,
      providers.map((p) => ({ id: p.nodeId, capacity: p.capacityBytes })),
      k,
    );
  }

  /** Compute the expected holders for shard `index` of `id` (`k = 1`). */
  shardHolders(
    id: string,
    index: number,
    providers: readonly StorageV2Provider[],
  ): number[] {
    return placementFor(
      shardId(id, index),
      providers.map((p) => ({ id: p.nodeId, capacity: p.capacityBytes })),
      1,
    );
  }
}

/**
 * Helper for callers that fetch individual shards and decode them locally:
 * reconstruct an erasure-coded object from shard bytes.
 */
export function reconstructObject(shards: readonly IndexedShard[], k: number): Uint8Array {
  return decodeObject(shards, k);
}
