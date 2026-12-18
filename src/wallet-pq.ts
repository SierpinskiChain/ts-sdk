/**
 * Post-quantum signing for the Sierpinski wallet (P23-T5).
 *
 * Mirrors `zig/src/crypto/pq.zig` and the v3 preimages in `domain.ts`.
 *
 * Key derivation: ML-DSA has no SLIP-0010 lattice path, so we derive a 32-byte
 * seed with HKDF-SHA256 from the Ed25519 HD key. That keeps one mnemonic,
 * deterministic keys, and no new key material to back up.
 *
 * Envelopes:
 *   - hybrid (`sig_version` 3, alg 4/5): Ed25519 ‖ ML-DSA over the same v3
 *     preimage; both halves must verify.
 *   - PQ only (`sig_version` 4, alg 2/3): ML-DSA only, used after sunset.
 */
import { blake3 } from "@noble/hashes/blake3";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { base58Encode } from "./base58.js";
import type { HdKey } from "./wallet-slip0010.js";
import { sign, toPublicKeyBytes, verify as ed25519VerifyImpl } from "./wallet-slip0010.js";
import { contractCallSigningMessage } from "./wallet-transaction.js";
import {
  SIG_VERSION_V3,
  SIG_VERSION_V4,
  callerAuthPreimageV3,
  transferPreimageV3,
  type PqSigVersion,
} from "./domain.js";

/** Address-registry algorithm IDs (consensus-critical). */
export const PQ_ALG = {
  ed25519: 1,
  mldsa65: 2,
  mldsa87: 3,
  hybridEd25519Mldsa65: 4,
  hybridEd25519Mldsa87: 5,
} as const;
export type PqAlg = (typeof PQ_ALG)[keyof typeof PQ_ALG];

/** v3 address body: 44 Base58 chars + ".sp" = 47. */
export const V3_ADDRESS_LEN = 44;
export const V3_FULL_LEN = V3_ADDRESS_LEN + 3;

const ADDRESS_V3_DOMAIN = "sierpinski-address-v3";
const PQ_KDF_SALT = "sierpinski-pq-mldsa-v1";
const UTF8 = new TextEncoder();

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function u16le(v: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v, true);
  return b;
}

/**
 * v3 address: `Base58(Blake3("sierpinski-address-v3" ‖ alg ‖ u16le(len(pk)) ‖ pk)[0..32])`
 * left-padded with `'1'` to 44 chars, plus `.sp`.
 */
export function addressV3(alg: number, pk: Uint8Array): string {
  const digest = blake3(
    concat([UTF8.encode(ADDRESS_V3_DOMAIN), Uint8Array.of(alg & 0xff), u16le(pk.length), pk]),
  );
  const body = base58Encode(digest).padStart(V3_ADDRESS_LEN, "1");
  return `${body}.sp`;
}

/** True when `addr` is a 47-char v3 `.sp` address. */
export function isV3Address(addr: string): boolean {
  return addr.length === V3_FULL_LEN && addr.endsWith(".sp");
}

/**
 * v3 contract address: the same algorithm-tagged commitment as an identity,
 * with the contract name appended as a CREATE2-style salt:
 *
 * `Base58(Blake3("sierpinski-address-v3" ‖ alg ‖ u16le(len(pk)) ‖ pk ‖
 *   u16le(len(salt)) ‖ salt)[0..32])`, padded to 44 chars, plus `.sp`.
 *
 * Must match `address.pubkeyToContractAddressV3` in the Zig node byte-for-byte.
 * The node derives default deployments with `alg = 1` (Ed25519) and `salt = name`.
 */
export function contractAddressV3(
  alg: number,
  pk: Uint8Array,
  salt: Uint8Array | string,
): string {
  const saltBytes = typeof salt === "string" ? UTF8.encode(salt) : salt;
  const digest = blake3(
    concat([
      UTF8.encode(ADDRESS_V3_DOMAIN),
      Uint8Array.of(alg & 0xff),
      u16le(pk.length),
      pk,
      u16le(saltBytes.length),
      saltBytes,
    ]),
  );
  const body = base58Encode(digest).padStart(V3_ADDRESS_LEN, "1");
  return `${body}.sp`;
}

export interface PqAccount {
  /** v3 `.sp` address for this key under `alg`. */
  address: string;
  /** Address-registry algorithm id the address commits to. */
  alg: PqAlg;
}

/**
 * Derive the v3 address for an Ed25519 HD key. `hybrid` (default) commits to
 * Ed25519‖ML-DSA; `pq-only` commits to the ML-DSA key alone (post-sunset).
 */
export function pqAccountAddress(
  key: HdKey,
  opts: { mode?: "hybrid" | "pq-only"; alg?: "mldsa65" | "mldsa87" } = {},
): PqAccount {
  const mode = opts.mode ?? "hybrid";
  const px = opts.alg ?? "mldsa65";
  const pq = derivePqKey(key, px);
  if (mode === "pq-only") {
    const alg = px === "mldsa87" ? PQ_ALG.mldsa87 : PQ_ALG.mldsa65;
    return { address: addressV3(alg, pq.publicKey), alg };
  }
  const alg = px === "mldsa87" ? PQ_ALG.hybridEd25519Mldsa87 : PQ_ALG.hybridEd25519Mldsa65;
  const pk = concat([toPublicKeyBytes(key), pq.publicKey]);
  return { address: addressV3(alg, pk), alg };
}

export interface PqKey {
  alg: "mldsa65" | "mldsa87";
  seed: Uint8Array;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/**
 * Deterministically derive an ML-DSA key from an Ed25519 HD key.
 * `info` is the algorithm name so the two parameter sets never share a seed.
 */
export function derivePqKey(key: HdKey, alg: "mldsa65" | "mldsa87" = "mldsa65"): PqKey {
  const seed = hkdf(sha256, key.privateKey, UTF8.encode(PQ_KDF_SALT), UTF8.encode(alg), 32);
  const kp = alg === "mldsa65" ? ml_dsa65.keygen(seed) : ml_dsa87.keygen(seed);
  return { alg, seed, publicKey: kp.publicKey, secretKey: kp.secretKey };
}

/** Deterministic ML-DSA signature (matches Zig `signer(null)`). */
export function pqSign(alg: "mldsa65" | "mldsa87", msg: Uint8Array, secretKey: Uint8Array): Uint8Array {
  const signer = alg === "mldsa65" ? ml_dsa65 : ml_dsa87;
  return signer.sign(msg, secretKey, { extraEntropy: false });
}

export function pqVerify(alg: "mldsa65" | "mldsa87", sig: Uint8Array, msg: Uint8Array, pk: Uint8Array): boolean {
  const signer = alg === "mldsa65" ? ml_dsa65 : ml_dsa87;
  try {
    return signer.verify(sig, msg, pk);
  } catch {
    return false;
  }
}

export interface PqSignedTx {
  from: string;
  to: string;
  amount: bigint;
  nonce: bigint;
  /** Concatenated signature: `ed25519‖mldsa` for hybrid, `mldsa` for PQ-only. */
  signature: string;
  /** Concatenated public key, matching the signature layout. */
  pubkey: string;
  sig_version: PqSigVersion;
  /** Address-registry algorithm ID carried in the envelope. */
  alg: PqAlg;
}

export interface PqSignOptions {
  chainId?: bigint;
  /** `hybrid` (default) protects against a break of either scheme. */
  mode?: "hybrid" | "pq-only";
  /** Defaults to ML-DSA-65, the user-transaction parameter set. */
  alg?: "mldsa65" | "mldsa87";
}

function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

export interface PqSignedContractCall {
  caller_pubkey: string;
  caller_signature: string;
  caller_ts_ms: number;
  caller_nonce: number;
  /** Address-registry algorithm id carried in the envelope. */
  caller_alg: PqAlg;
  /** Envelope version: 3 hybrid, 4 PQ-only. */
  caller_sig_version: number;
}

/**
 * Sign a contract call with a PQ envelope. The node verifies the same UTF-8
 * message as the Ed25519 path:
 * `spc-contract-call-v1|{chain_id}|{contract_sp}|{method}|{args}|{ts}|{nonce}`.
 *
 * A v1/v2 caller can only use `hybrid` (it binds the Ed25519 half); `pq-only`
 * requires the caller address to be v3.
 */
export function signContractCallPq(
  key: HdKey,
  contractSp: string,
  method: string,
  args: string,
  nonce: number,
  opts: Omit<PqSignOptions, "chainId"> & { chainId: number | bigint; timestampMs?: number },
): PqSignedContractCall {
  const ts = opts.timestampMs ?? Date.now();
  const mode = opts.mode ?? "hybrid";
  const px = opts.alg ?? "mldsa65";
  const msg = new TextEncoder().encode(
    contractCallSigningMessage(contractSp, method, args, ts, nonce, opts.chainId),
  );
  const pq = derivePqKey(key, px);
  const edPk = toPublicKeyBytes(key);

  if (mode === "pq-only") {
    const alg = px === "mldsa87" ? PQ_ALG.mldsa87 : PQ_ALG.mldsa65;
    const signature = pqSign(px, msg, pq.secretKey);
    return {
      caller_pubkey: toHex(pq.publicKey),
      caller_signature: toHex(signature),
      caller_ts_ms: ts,
      caller_nonce: nonce,
      caller_alg: alg,
      caller_sig_version: SIG_VERSION_V4,
    };
  }

  const alg = px === "mldsa87" ? PQ_ALG.hybridEd25519Mldsa87 : PQ_ALG.hybridEd25519Mldsa65;
  const edSig = sign(key, msg);
  const pqSig = pqSign(px, msg, pq.secretKey);
  return {
    caller_pubkey: toHex(concat([edPk, pq.publicKey])),
    caller_signature: toHex(concat([edSig, pqSig])),
    caller_ts_ms: ts,
    caller_nonce: nonce,
    caller_alg: alg,
    caller_sig_version: SIG_VERSION_V3,
  };
}

/**
 * Sign an authenticated RPC caller with a PQ envelope, mirroring the node's
 * `verifySignedCallerAuth` for a v3 address: the hybrid (or pq-only) envelope
 * is over `callerAuthPreimageV3(chainId, method, principal, ts, nonce, alg)`.
 *
 * Returns the fields to merge into the RPC params alongside `caller_principal`.
 */
export function signCallerAuthPq(
  key: HdKey,
  method: string,
  principal: bigint,
  nonce: number,
  opts: { chainId: bigint; timestampMs?: number; mode?: "hybrid" | "pq-only"; alg?: "mldsa65" | "mldsa87" },
): PqSignedContractCall {
  const ts = opts.timestampMs ?? Date.now();
  const mode = opts.mode ?? "hybrid";
  const px = opts.alg ?? "mldsa65";
  const pq = derivePqKey(key, px);
  const edPk = toPublicKeyBytes(key);

  if (mode === "pq-only") {
    const alg = px === "mldsa87" ? PQ_ALG.mldsa87 : PQ_ALG.mldsa65;
    const msg = callerAuthPreimageV3(opts.chainId, method, principal, ts, BigInt(nonce), alg);
    return {
      caller_pubkey: toHex(pq.publicKey),
      caller_signature: toHex(pqSign(px, msg, pq.secretKey)),
      caller_ts_ms: ts,
      caller_nonce: nonce,
      caller_alg: alg,
      caller_sig_version: SIG_VERSION_V4,
    };
  }

  const alg = px === "mldsa87" ? PQ_ALG.hybridEd25519Mldsa87 : PQ_ALG.hybridEd25519Mldsa65;
  const msg = callerAuthPreimageV3(opts.chainId, method, principal, ts, BigInt(nonce), alg);
  return {
    caller_pubkey: toHex(concat([edPk, pq.publicKey])),
    caller_signature: toHex(concat([sign(key, msg), pqSign(px, msg, pq.secretKey)])),
    caller_ts_ms: ts,
    caller_nonce: nonce,
    caller_alg: alg,
    caller_sig_version: SIG_VERSION_V3,
  };
}

/**
 * Sign a native transfer with a post-quantum envelope and return it in the
 * shape `sendTransaction` expects (fields are hex-encoded strings).
 */
export function signTransferPq(
  key: HdKey,
  from: string,
  to: string,
  amount: bigint,
  nonce: bigint,
  opts: PqSignOptions = {},
): PqSignedTx {
  const chainId = opts.chainId ?? 0n;
  const mode = opts.mode ?? "hybrid";
  const px = opts.alg ?? "mldsa65";
  const pq = derivePqKey(key, px);

  if (mode === "pq-only") {
    const alg = px === "mldsa65" ? PQ_ALG.mldsa65 : PQ_ALG.mldsa87;
    const msg = transferPreimageV3(chainId, from, to, amount, nonce, alg);
    const signature = pqSign(px, msg, pq.secretKey);
    return {
      from, to, amount, nonce,
      signature: toHex(signature),
      pubkey: toHex(pq.publicKey),
      sig_version: SIG_VERSION_V4,
      alg,
    };
  }

  const alg = px === "mldsa65" ? PQ_ALG.hybridEd25519Mldsa65 : PQ_ALG.hybridEd25519Mldsa87;
  const msg = transferPreimageV3(chainId, from, to, amount, nonce, alg);
  const edSig = sign(key, msg);
  const pqSig = pqSign(px, msg, pq.secretKey);
  const edPk = toPublicKeyBytes(key);
  return {
    from, to, amount, nonce,
    signature: toHex(concat([edSig, pqSig])),
    pubkey: toHex(concat([edPk, pq.publicKey])),
    sig_version: SIG_VERSION_V3,
    alg,
  };
}

/**
 * Verify a v3/v4 transfer envelope exactly as a node does. Useful for wallet
 * self-checks and for tests.
 */
export function verifyTransferPq(
  tx: PqSignedTx,
  chainId: bigint = 0n,
): boolean {
  const pk = fromHex(tx.pubkey);
  const sig = fromHex(tx.signature);
  const msg = transferPreimageV3(chainId, tx.from, tx.to, tx.amount, tx.nonce, tx.alg);

  if (tx.sig_version === SIG_VERSION_V4) {
    const px = tx.alg === PQ_ALG.mldsa87 ? "mldsa87" : "mldsa65";
    return pqVerify(px, sig, msg, pk);
  }
  if (tx.sig_version !== SIG_VERSION_V3) return false;

  // Hybrid: verify the Ed25519 half, then the ML-DSA half.
  const px = tx.alg === PQ_ALG.hybridEd25519Mldsa87 ? "mldsa87" : "mldsa65";
  const edPk = pk.subarray(0, 32);
  const pqPk = pk.subarray(32);
  const edSig = sig.subarray(0, 64);
  const pqSig = sig.subarray(64);
  let edOk = false;
  try {
    edOk = ed25519VerifyImpl(edSig, msg, edPk);
  } catch {
    return false;
  }
  if (!edOk) return false;
  return pqVerify(px, pqSig, msg, pqPk);
}

function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error("odd hex length");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
