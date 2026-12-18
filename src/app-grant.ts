/**
 * App Namespace grant envelopes (S3, TypeScript mirror of
 * `zig/src/core/app_grant.zig`).
 *
 * The app key is sealed to a member's ML-KEM-768 public key with the
 * `kem-wrap` v1 envelope. The node never sees the key; the chain carries only
 * the 32-byte commitment returned by {@link appGrantCommitment}.
 *
 * Plaintext layout (little-endian integers):
 *   [0..32] app_key  [32..40] namespace_id  [40..48] member  [48..50] key_version
 */
import { blake3 } from "@noble/hashes/blake3";
import {
  envelopeLen,
  envelopePlaintextLen,
  unwrapSecret,
  wrapSecret,
} from "./kem-wrap.js";

export const APP_KEY_LEN = 32;
export const GRANT_PLAINTEXT_LEN = APP_KEY_LEN + 8 + 8 + 2;
export const GRANT_COMMITMENT_DOMAIN = "spc-app-grant-v2";
export const GRANT_ENVELOPE_LEN = envelopeLen(GRANT_PLAINTEXT_LEN);

const DOMAIN = new TextEncoder().encode(GRANT_COMMITMENT_DOMAIN);
const MAX_U64 = (1n << 64n) - 1n;

export interface AppGrantBinding {
  namespaceId: bigint | number | string;
  member: bigint | number | string;
  keyVersion: number;
}

export interface AppGrantOpening extends AppGrantBinding {
  appKey: Uint8Array;
}

function toU64(value: bigint | number | string, field: string): bigint {
  const n = typeof value === "bigint" ? value : BigInt(value);
  if (n < 0n || n > MAX_U64) throw new Error(`${field} must fit in u64`);
  return n;
}

function writeU64LE(out: Uint8Array, offset: number, value: bigint): void {
  let v = value;
  for (let i = 0; i < 8; i += 1) {
    out[offset + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

function readU64LE(input: Uint8Array, offset: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i -= 1) v = (v << 8n) | BigInt(input[offset + i]);
  return v;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Seal `appKey` for one member. `recipientPk` is an ML-KEM-768 public key. */
export async function sealAppGrant(
  appKey: Uint8Array,
  recipientPk: Uint8Array,
  binding: AppGrantBinding,
): Promise<Uint8Array> {
  if (appKey.length !== APP_KEY_LEN) throw new Error(`app key must be ${APP_KEY_LEN} bytes`);
  if (binding.keyVersion <= 0 || binding.keyVersion > 0xffff) {
    throw new Error("keyVersion must be 1..65535");
  }
  const plaintext = new Uint8Array(GRANT_PLAINTEXT_LEN);
  plaintext.set(appKey, 0);
  writeU64LE(plaintext, APP_KEY_LEN, toU64(binding.namespaceId, "namespaceId"));
  writeU64LE(plaintext, APP_KEY_LEN + 8, toU64(binding.member, "member"));
  plaintext[APP_KEY_LEN + 16] = binding.keyVersion & 0xff;
  plaintext[APP_KEY_LEN + 17] = (binding.keyVersion >> 8) & 0xff;
  try {
    return await wrapSecret(recipientPk, plaintext);
  } finally {
    plaintext.fill(0);
  }
}

/** Open a grant envelope with the member's ML-KEM-768 secret key. */
export async function openAppGrant(
  recipientSk: Uint8Array,
  envelope: Uint8Array,
): Promise<AppGrantOpening> {
  const ptLen = envelopePlaintextLen(envelope);
  if (ptLen !== GRANT_PLAINTEXT_LEN) throw new Error("not an app grant envelope");
  const plaintext = await unwrapSecret(recipientSk, envelope);
  try {
    const namespaceId = readU64LE(plaintext, APP_KEY_LEN);
    const member = readU64LE(plaintext, APP_KEY_LEN + 8);
    const keyVersion = plaintext[APP_KEY_LEN + 16] | (plaintext[APP_KEY_LEN + 17] << 8);
    return {
      appKey: plaintext.slice(0, APP_KEY_LEN),
      namespaceId,
      member,
      keyVersion,
    };
  } finally {
    plaintext.fill(0);
  }
}

/** The `commitment` argument `appGrant` carries on-chain. */
export function appGrantCommitment(envelope: Uint8Array): Uint8Array {
  return blake3(concat([DOMAIN, envelope]));
}

/** Hex form of {@link appGrantCommitment}, as the RPC expects it. */
export function appGrantCommitmentHex(envelope: Uint8Array): string {
  return bytesToHex(appGrantCommitment(envelope));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) throw new Error("hex string must have an even length");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error("invalid hex string");
    out[i] = byte;
  }
  return out;
}
