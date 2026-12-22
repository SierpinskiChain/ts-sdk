/**
 * Delegated contract-write sessions (docs/delegated-contract-write-session.md).
 *
 * The owner signs ONE grant op (`callerDelegateGrant`) authorizing a delegate
 * key to call one contract method until an expiry; the app then signs each
 * `callContract` with the delegate key over `contractDelegateCallMessage`.
 *
 * The byte layouts here mirror the node exactly:
 *   - grant op_data (families/delegates.zig)
 *   - delegate preimage (state_op_proof.contractDelegatePreimage)
 */
import { blake3 } from "@noble/hashes/blake3";

/** Longest lifetime a grant may have (1 hour), enforced at apply time. */
export const MAX_GRANT_LIFETIME_MS = 60 * 60 * 1000;
export const MAX_ADDRESS_LEN = 47;
export const MAX_METHOD_LEN = 31;

/** BLAKE3-256 of the delegate public-key bytes — mirrors `delegates.pubkeyHash`. */
export function delegatePubkeyHash(pk: Uint8Array): Uint8Array {
  return blake3(pk);
}

/**
 * `spc-contract-call-delegate-v1|<chain_id>|<owner_sp>|<contract>|<method>|<args>|<ts_ms>|<nonce>`
 * The exact UTF-8 string the delegate key signs for a delegated `callContract`.
 */
export function contractDelegateCallMessage(
  chainId: number | bigint,
  owner: string,
  contract: string,
  method: string,
  args: string,
  timestampMs: number,
  nonce: number,
): Uint8Array {
  return new TextEncoder().encode(
    `spc-contract-call-delegate-v1|${chainId}|${owner}|${contract}|${method}|${args}|${timestampMs}|${nonce}`,
  );
}

// ── Storage delegate scope (docs/delegated-contract-write-session.md §5.9) ──
//
// A storage grant (contract_sp = "storage") lets a delegate key sign the
// Storage v2 write RPCs (storagePut / storageDelete). The preimage has its own
// domain and binds the canonical storage args — mirrors
// `state_op_proof.storageDelegatePreimage` / `storageDelegateArgs*` on the node.

/** Reserved `contract_sp` scope a storage delegate grant is keyed by (not a `.sp` address). */
export const STORAGE_DELEGATE_SCOPE = "storage";

/**
 * `spc-storage-delegate-v1|<chain_id>|<owner_sp>|<method>|<args>|<ts_ms>|<nonce>`
 * The exact UTF-8 string the delegate key signs for a delegated storage RPC.
 */
export function storageDelegateCallMessage(
  chainId: number | bigint,
  owner: string,
  method: string,
  args: string,
  timestampMs: number,
  nonce: number,
): Uint8Array {
  return new TextEncoder().encode(
    `spc-storage-delegate-v1|${chainId}|${owner}|${method}|${args}|${timestampMs}|${nonce}`,
  );
}

/**
 * BLAKE3 over the decoded shard bytes in index order → lowercase hex — mirrors
 * `state_op_proof.storageShardsDigestHex` (4-byte LE count, then each shard's
 * 4-byte LE length + bytes). The client hashes the bytes before base64; the
 * node hashes them after base64 decode, so both see the same bytes.
 */
export function storageShardsDigestHex(shards: Uint8Array[]): string {
  const n = shards.length;
  const countLe = new Uint8Array(4);
  new DataView(countLe.buffer).setUint32(0, n, true);
  const pieces: Uint8Array[] = [countLe];
  for (const s of shards) {
    const lenLe = new Uint8Array(4);
    new DataView(lenLe.buffer).setUint32(0, s.length, true);
    pieces.push(lenLe, s);
  }
  const total = pieces.reduce((acc, p) => acc + p.length, 0);
  const joined = new Uint8Array(total);
  let pos = 0;
  for (const p of pieces) {
    joined.set(p, pos);
    pos += p.length;
  }
  return bytesToHex(blake3(joined));
}

/**
 * Canonical args for a delegated `storagePut`:
 * `put|<id_hex>|<k>|<p>|<pin 0|1>|<owner>|<blake3(shards) hex>`.
 * Mirrors `state_op_proof.storageDelegateArgsPut`.
 */
export function storageDelegateArgsPut(input: {
  idHex: string;
  k: number;
  p: number;
  pinned: boolean;
  owner: string;
  shards: Uint8Array[];
}): string {
  const digest = storageShardsDigestHex(input.shards);
  return `put|${input.idHex}|${input.k}|${input.p}|${input.pinned ? 1 : 0}|${input.owner}|${digest}`;
}

/** Canonical args for a delegated `storageDelete`: `del|<id_hex>`. */
export function storageDelegateArgsDelete(idHex: string): string {
  return `del|${idHex}`;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export interface DelegateGrantInput {
  /** Owner account `.sp` address (the grant's owner; must equal the tx signer). */
  owner: string;
  /** Delegate public-key bytes. */
  delegatePubkey: Uint8Array;
  /** pq.Alg id (1 Ed25519, 2/3 ML-DSA, 4/5 hybrid). Default 1. */
  delegateAlg?: number;
  /** The ONE contract the delegate may call. */
  contract: string;
  /** The ONE method the delegate may call. */
  method: string;
  /** Absolute expiry, ms since epoch; must be ≤ now + 1 h at apply time. */
  expiryMs: number;
  /** Optional use cap; 0 = unbounded. */
  maxUses?: number;
  /** Owner-supplied grant nonce for op dedup. */
  grantNonce: number;
}

/**
 * Encode the `caller_delegate_grant` op_data:
 *   [owner:8 LE][pk_hash:32][alg:1][con_len:1][con][meth_len:1][meth]
 *   [expiry:8 LE][max_uses:8 LE][grant_nonce:8 LE]
 */
export function encodeDelegateGrantOp(input: DelegateGrantInput): Uint8Array {
  const ownerBytes = ownerToU64Bytes(input.owner);
  const pkHash = delegatePubkeyHash(input.delegatePubkey);
  const contract = new TextEncoder().encode(input.contract);
  const method = new TextEncoder().encode(input.method);
  if (contract.length === 0 || contract.length > MAX_ADDRESS_LEN) {
    throw new Error("contract must be 1..47 bytes");
  }
  if (method.length === 0 || method.length > MAX_METHOD_LEN) {
    throw new Error("method must be 1..31 bytes");
  }
  const out = new Uint8Array(8 + 32 + 1 + 1 + contract.length + 1 + method.length + 8 + 8 + 8);
  let pos = 0;
  out.set(ownerBytes, pos);
  pos += 8;
  out.set(pkHash, pos);
  pos += 32;
  out[pos++] = input.delegateAlg ?? 1;
  out[pos++] = contract.length;
  out.set(contract, pos);
  pos += contract.length;
  out[pos++] = method.length;
  out.set(method, pos);
  pos += method.length;
  writeU64LE(out, pos, BigInt(input.expiryMs));
  pos += 8;
  writeU64LE(out, pos, BigInt(input.maxUses ?? 0));
  pos += 8;
  writeU64LE(out, pos, BigInt(input.grantNonce));
  pos += 8;
  return out;
}

/**
 * Encode the `caller_delegate_revoke` op_data:
 *   [owner:8 LE][pk_hash:32][grant_id:8 LE]
 */
export function encodeDelegateRevokeOp(owner: string, grantId: bigint, pkHash?: Uint8Array): Uint8Array {
  const out = new Uint8Array(48);
  out.set(ownerToU64Bytes(owner), 0);
  if (pkHash) out.set(pkHash.subarray(0, 32), 8);
  writeU64LE(out, 40, grantId);
  return out;
}

/** Deterministic grant id, matching `delegates.deriveGrantId` (node). */
export function deriveGrantId(
  owner: string,
  delegatePubkey: Uint8Array,
  contract: string,
  method: string,
): bigint {
  const parts = [
    new TextEncoder().encode("spc-delegate-grant-id-v1"),
    ownerToU64Bytes(owner),
    delegatePubkeyHash(delegatePubkey),
    new TextEncoder().encode(contract),
    new TextEncoder().encode(method),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const joined = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    joined.set(p, pos);
    pos += p.length;
  }
  const digest = blake3(joined);
  let id = 0n;
  for (let i = 7; i >= 0; i--) id = (id << 8n) | BigInt(digest[i]);
  return id;
}

// ── internals ────────────────────────────────────────────────────────────────

function writeU64LE(out: Uint8Array, pos: number, v: bigint): void {
  let x = BigInt.asUintN(64, v);
  for (let i = 0; i < 8; i++) {
    out[pos + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}

/** `address.toU64` — mirrors `site.ts addressToPrincipal` (address.zig). */
function ownerToU64Bytes(address: string): Uint8Array {
  if (!/^[1-9A-HJ-NP-Za-km-z]{44}\.sp$/.test(address)) {
    throw new Error(`invalid v3 .sp address: ${address}`);
  }
  const body = address.slice(0, 44);
  const domain = new TextEncoder().encode("sierpinski-address-u64-v3");
  const preimage = new Uint8Array(domain.length + body.length);
  preimage.set(domain, 0);
  preimage.set(new TextEncoder().encode(body), domain.length);
  const digest = blake3(preimage);
  return digest.subarray(0, 8);
}
