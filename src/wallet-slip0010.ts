/**
 * SLIP-0010 hierarchical key derivation for ed25519.
 * Uses @noble/curves (pure JS, browser-safe) for ed25519 operations.
 * Uses @noble/hashes for HMAC-SHA512 and SHA-256.
 *
 * Derivation path: m/44'/709'/0'/0'/index'
 * (all hardened — required by SLIP-0010 for ed25519)
 */
import { ed25519 } from "@noble/curves/ed25519";
import { hmac } from "@noble/hashes/hmac";
import { sha512 } from "@noble/hashes/sha512";
import { blake3 } from "@noble/hashes/blake3";
import { base58Encode } from "./base58.js";

export const HARDENED = 0x80000000;
export const COIN_TYPE = 709; // Sierpinski BIP-44 coin type
export const ADDRESS_LEN = 15; // "xxxxxxxxxxxx.sp"

export interface HdKey {
  readonly privateKey: Uint8Array; // 32-byte ed25519 seed
  readonly chainCode: Uint8Array;  // 32-byte chain code
}

// ── Key derivation ────────────────────────────────────────────────────────────

/** Derive the master key from a 64-byte seed (SLIP-0010 spec). */
export function masterFromSeed(seed: Uint8Array): HdKey {
  const I = hmac(sha512, new TextEncoder().encode("ed25519 seed"), seed);
  return { privateKey: I.slice(0, 32), chainCode: I.slice(32, 64) };
}

/**
 * Derive a hardened child key.  The HARDENED flag is added automatically.
 * SLIP-0010 ed25519 only supports hardened derivation.
 */
export function deriveChild(parent: HdKey, index: number): HdKey {
  const hindex = (index | HARDENED) >>> 0;
  const data = new Uint8Array(37);
  data[0] = 0x00;
  data.set(parent.privateKey, 1);
  new DataView(data.buffer).setUint32(33, hindex, false /* big-endian */);
  const I = hmac(sha512, parent.chainCode, data);
  return { privateKey: I.slice(0, 32), chainCode: I.slice(32, 64) };
}

/** Derive key at m/44'/709'/0'/0'/index'. */
export function derivePath(seed: Uint8Array, index: number): HdKey {
  const master  = masterFromSeed(seed);
  const purpose = deriveChild(master, 44);
  const coin    = deriveChild(purpose, COIN_TYPE);
  const account = deriveChild(coin, 0);
  const change  = deriveChild(account, 0);
  return deriveChild(change, index);
}

// ── Key operations ────────────────────────────────────────────────────────────

/** Return the 32-byte compressed public key for an HdKey. */
export function toPublicKeyBytes(key: HdKey): Uint8Array {
  return ed25519.getPublicKey(key.privateKey);
}

/** Sign a message with an HdKey. Returns 64-byte signature. */
export function sign(key: HdKey, message: Uint8Array): Uint8Array {
  return ed25519.sign(message, key.privateKey);
}

/** Verify an ed25519 signature. */
export function verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  return ed25519.verify(signature, message, publicKey);
}

// ── Address derivation ────────────────────────────────────────────────────────

/**
 * Compute the Sierpinski v1 address: Base58 of Blake3(pubkey)[0..10] + ".sp"
 * (12 chars, ~80-bit space). Kept for the dual-accept window.
 * e.g. "AGjXpZq4RmTf.sp"
 */
export function toAddress(key: HdKey): string {
  return pubkeyToAddressV1(toPublicKeyBytes(key));
}

/**
 * Legacy v1 address for raw 32-byte public key material:
 * `Base58(Blake3(pubkey)[0..10])` truncated to 12 chars, plus `.sp`.
 */
export function pubkeyToAddressV1(pubkey: Uint8Array): string {
  const hash = blake3(pubkey);
  const b58 = base58Encode(hash.slice(0, 10));
  return `${b58.slice(0, 12)}.sp`;
}

/** v2 address body length (22 Base58 chars, 128-bit space). */
export const V2_ADDRESS_LEN = 22;

/**
 * Compute the Sierpinski v2 address:
 * `Base58(Blake3("sierpinski-address-v2" || pubkey)[0..16])`, normalised to
 * exactly 22 characters with base58 `1` padding, plus ".sp" (25 chars total).
 *
 * Must match `address.pubkeyToAddressV2` in the Zig node byte-for-byte.
 */
export function toAddressV2(key: HdKey): string {
  return pubkeyToAddressV2(toPublicKeyBytes(key));
}

/** v2 address for raw 32-byte public key material (cross-language KAT hook). */
export function pubkeyToAddressV2(pubkey: Uint8Array): string {
  const domain = new TextEncoder().encode("sierpinski-address-v2");
  const input = new Uint8Array(domain.length + pubkey.length);
  input.set(domain, 0);
  input.set(pubkey, domain.length);
  const hash = blake3(input);
  const b58 = base58Encode(hash.slice(0, 16));
  if (b58.length > V2_ADDRESS_LEN) throw new Error("v2 address encoding too long");
  const padded = b58.padStart(V2_ADDRESS_LEN, "1");
  return `${padded}.sp`;
}

/** Address format used for newly created accounts. */
export type AddressVersion = 1 | 2 | 3;

export interface AddressAliases {
  /** Legacy 15-character address. */
  v1: string;
  /** Current 25-character address. */
  v2: string;
}

/**
 * Both addresses for one public key. The same key controls both, so a dApp can
 * keep a v1-era session valid after the user upgrades to v2.
 */
export function addressAliases(pubkey: Uint8Array): AddressAliases {
  return { v1: pubkeyToAddressV1(pubkey), v2: pubkeyToAddressV2(pubkey) };
}

/** 1 for a 15-char legacy address, 2 for 25 chars, 3 for 47, null if malformed. */
export function addressVersionOf(addr: string): AddressVersion | null {
  if (!isValidAddress(addr)) return null;
  if (addr.length === 15) return 1;
  if (addr.length === 47) return 3;
  return 2;
}

/** Derive the address for `key` at the requested width (v1/v2 only). */
export function toAddressVersioned(key: HdKey, version: AddressVersion): string {
  if (version === 3) {
    throw new Error("v3 addresses are algorithm-tagged: use addressV3(alg, pk)");
  }
  return version === 2 ? toAddressV2(key) : toAddress(key);
}

/** True for a well-formed v1 (15), v2 (25) or v3 (47) `.sp` address. */
export function isValidAddress(addr: string): boolean {
  const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
  if (addr.endsWith(".sp")) {
    const body = addr.slice(0, -3);
    if (!B58.test(body)) return false;
    return body.length === 12 || body.length === V2_ADDRESS_LEN || body.length === 44;
  }
  return false;
}

// ── Seed stretching ───────────────────────────────────────────────────────────

/** Stretch 16-byte entropy to a 64-byte seed (matches Zig wallet). */
export function seedFromEntropy(entropy: Uint8Array): Uint8Array {
  return hmac(sha512, new TextEncoder().encode("Sierpinski seed v1"), entropy);
}
