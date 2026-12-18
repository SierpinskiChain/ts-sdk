/**
 * Signing domain separation (mirrors the Zig `core/domain.zig`).
 *
 * v1 preimages concatenate fields with no domain tag or chain id, so a
 * signature can be replayed across chains or confused with another operation
 * type. v2 preimages prefix every message with a fixed domain string, a
 * one-byte operation tag, and the chain id, and length-prefix variable-size
 * fields to remove concatenation ambiguity.
 *
 * The wire layout must stay byte-for-byte identical to the Zig implementation;
 * the known-answer vectors are shared between the Zig and TypeScript tests.
 */
import { blake3 } from "@noble/hashes/blake3";

export const SIG_VERSION_LEGACY = 1 as const;
export const SIG_VERSION_V2 = 2 as const;
export type SigVersion = typeof SIG_VERSION_LEGACY | typeof SIG_VERSION_V2;

/** Fixed domain prefix for every v2 preimage (ASCII, 6 bytes). */
export const DOMAIN_PREFIX = "SPC/v2";

export const DomainTag = {
  transfer: 1,
  callerAuth: 2,
  mpcThreshold: 3,
  oraclePrice: 4,
  oracleReserve: 5,
  auditTip: 6,
  btcWithdraw: 7,
  storagePor: 8,
  tokenTransfer: 9,
  blockProposal: 10,
} as const;

const UTF8 = new TextEncoder();

function u16le(v: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v, true);
  return b;
}

function u64le(v: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}

function utf8(s: string): Uint8Array {
  return UTF8.encode(s);
}

/** One-byte length prefix, matching the Zig `putBytes` + `@min(len, max)`. */
function lp1(bytes: Uint8Array, max = 255): Uint8Array {
  const n = Math.min(bytes.length, max);
  const out = new Uint8Array(1 + n);
  out[0] = n;
  out.set(bytes.subarray(0, n), 1);
  return out;
}

/** Two-byte little-endian length prefix, matching the Zig `putU16`. */
function lp2(bytes: Uint8Array, max = 256): Uint8Array {
  const n = Math.min(bytes.length, max);
  const out = new Uint8Array(2 + n);
  new DataView(out.buffer).setUint16(0, n, true);
  out.set(bytes.subarray(0, n), 2);
  return out;
}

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

function header(tag: number, chainId: bigint): Uint8Array {
  return concat([utf8(DOMAIN_PREFIX), Uint8Array.of(tag), u64le(chainId)]);
}

/** v2 native transfer preimage. */
export function transferPreimage(
  chainId: bigint,
  from: string,
  to: string,
  amount: bigint,
  nonce: bigint,
): Uint8Array {
  return concat([
    header(DomainTag.transfer, chainId),
    lp1(utf8(from)),
    lp1(utf8(to)),
    u64le(amount),
    u64le(nonce),
  ]);
}

/** v2 token transfer preimage (binds the sender, unlike the legacy string). */
export function tokenTransferPreimage(
  chainId: bigint,
  from: string,
  tokenSymbol: string,
  to: string,
  amount: bigint,
  nonce: bigint,
): Uint8Array {
  return concat([
    header(DomainTag.tokenTransfer, chainId),
    lp1(utf8(from)),
    lp1(utf8(tokenSymbol), 32),
    lp1(utf8(to)),
    u64le(amount),
    u64le(nonce),
  ]);
}

/** v2 caller-auth preimage. */
export function callerAuthPreimage(
  chainId: bigint,
  method: string,
  principal: bigint,
  timestampMs: number | bigint,
  nonce: bigint,
): Uint8Array {
  return concat([
    header(DomainTag.callerAuth, chainId),
    lp2(utf8(method)),
    u64le(principal),
    u64le(BigInt(timestampMs)),
    u64le(nonce),
  ]);
}

/**
 * v2 MPC threshold-execution preimage (mirrors `domain.zig`
 * `mpcThresholdPreimage`): header || account_id || tx_id || type || data.
 */
export function mpcThresholdPreimage(
  chainId: bigint,
  accountId: bigint,
  txId: bigint,
  proposalType: number,
  data: Uint8Array,
): Uint8Array {
  return concat([
    header(DomainTag.mpcThreshold, chainId),
    u64le(accountId),
    u64le(txId),
    Uint8Array.of(proposalType & 0xff),
    lp2(data),
  ]);
}

/**
 * Legacy v1 caller-auth bytes: BLAKE3(method)[0..8] || principal_le8 ||
 * timestamp_ms_le8 || nonce_le8. Kept for the migration window.
 */
export function callerAuthSigningBytesLegacy(
  method: string,
  principal: bigint,
  timestampMs: number | bigint,
  nonce: bigint,
): Uint8Array {
  const digest = blake3(utf8(method));
  const out = new Uint8Array(32);
  out.set(digest.subarray(0, 8), 0);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(8, principal, true);
  dv.setBigUint64(16, BigInt(timestampMs), true);
  dv.setBigUint64(24, nonce, true);
  return out;
}

/**
 * Derive the principal id from a public key: BLAKE3(pubkey)[0..8] as a
 * little-endian u64. Mirrors `trust_sync.issuerIdFromPublicKey`.
 */
export function issuerIdFromPublicKey(pubkey: Uint8Array): bigint {
  const digest = blake3(pubkey);
  return new DataView(digest.buffer, digest.byteOffset, 8).getBigUint64(0, true);
}

// ── v3/v4 (algorithm-tagged) preimages ──────────────────────────────────────
// Mirrors `zig/src/core/domain.zig`. The algorithm byte is the address-registry
// ID and is also hashed into the v3 address.

export const SIG_VERSION_V3 = 3 as const;
export const SIG_VERSION_V4 = 4 as const;
export type PqSigVersion = typeof SIG_VERSION_V3 | typeof SIG_VERSION_V4;

/** Domain prefix for every v3 preimage (ASCII, 6 bytes). */
export const DOMAIN_PREFIX_V3 = "SPC/v3";

function headerV3(tag: number, chainId: bigint, alg: number): Uint8Array {
  return concat([utf8(DOMAIN_PREFIX_V3), Uint8Array.of(tag), u64le(chainId), Uint8Array.of(alg & 0xff)]);
}

/** v3 native transfer preimage: `"SPC/v3" || tag || chain_id || alg || ...`. */
export function transferPreimageV3(
  chainId: bigint,
  from: string,
  to: string,
  amount: bigint,
  nonce: bigint,
  alg: number,
): Uint8Array {
  return concat([
    headerV3(DomainTag.transfer, chainId, alg),
    lp1(utf8(from)),
    lp1(utf8(to)),
    u64le(amount),
    u64le(nonce),
  ]);
}

/** v3 token-transfer preimage. */
export function tokenTransferPreimageV3(
  chainId: bigint,
  from: string,
  tokenSymbol: string,
  to: string,
  amount: bigint,
  nonce: bigint,
  alg: number,
): Uint8Array {
  return concat([
    headerV3(DomainTag.tokenTransfer, chainId, alg),
    lp1(utf8(from)),
    lp1(utf8(tokenSymbol), 32),
    lp1(utf8(to)),
    u64le(amount),
    u64le(nonce),
  ]);
}

/** v3 caller-auth preimage. */
export function callerAuthPreimageV3(
  chainId: bigint,
  method: string,
  principal: bigint,
  timestampMs: number | bigint,
  nonce: bigint,
  alg: number,
): Uint8Array {
  return concat([
    headerV3(DomainTag.callerAuth, chainId, alg),
    lp2(utf8(method)),
    u64le(principal),
    u64le(BigInt(timestampMs)),
    u64le(nonce),
  ]);
}
