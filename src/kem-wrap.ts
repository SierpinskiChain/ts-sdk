/**
 * ML-KEM-768 at-rest secret wrapping (TypeScript, mirrors
 * `zig/src/core/kem_wrap.zig`).
 *
 * Envelope v1 (little-endian integers):
 *   [0] version=1  [1] kem_id=1  [2..4] ct_len=1088  [4..8] pt_len
 *   [8..8+ct] kem ciphertext  [..12] aes-gcm nonce  [..pt] ciphertext  [..16] tag
 *
 * The AES-256-GCM key is HKDF-SHA256(shared_secret, salt=header). A fresh
 * encapsulation and nonce are used per wrap, so the key is one-time.
 *
 * Use this for long-lived secrets at rest: MPC shares, KYC document keys
 * (DEKs), escrow attachments. The Zig and TS envelopes are byte-compatible
 * (both implement FIPS 203 ML-KEM-768), so `sierpinski rewrap-envelope` can
 * migrate a TS-wrapped blob and vice versa.
 */
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

export const KEM_WRAP_VERSION = 1;
export const KEM_ID_MLKEM768 = 1;
export const EK_LEN = 1184;
export const CT_LEN = 1088;
export const NONCE_LEN = 12;
export const TAG_LEN = 16;
export const HEADER_LEN = 8;
export const OVERHEAD = HEADER_LEN + CT_LEN + NONCE_LEN + TAG_LEN;
/** ML-KEM-768 keygen seed length (d ‖ z). */
export const KEYGEN_SEED_LEN = 64;

const KEY_INFO = "sierpinski-kem-wrap-v1 key";
const UTF8 = new TextEncoder();

export interface KemKeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/** Deterministic keypair for tests / reproducible provisioning. */
export function generateKemKeyPair(seed?: Uint8Array): KemKeyPair {
  const s = seed ?? crypto.getRandomValues(new Uint8Array(KEYGEN_SEED_LEN));
  if (s.length !== KEYGEN_SEED_LEN) throw new Error(`seed must be ${KEYGEN_SEED_LEN} bytes`);
  const kp = ml_kem768.keygen(s);
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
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

function buildHeader(ptLen: number): Uint8Array {
  const h = new Uint8Array(HEADER_LEN);
  const dv = new DataView(h.buffer);
  h[0] = KEM_WRAP_VERSION;
  h[1] = KEM_ID_MLKEM768;
  dv.setUint16(2, CT_LEN, true);
  dv.setUint32(4, ptLen, true);
  return h;
}

function deriveKey(shared: Uint8Array, header: Uint8Array): Uint8Array {
  return hkdf(sha256, shared, header, UTF8.encode(KEY_INFO), 32);
}

/** Plaintext length declared by a well-formed envelope, or null. */
export function envelopePlaintextLen(envelope: Uint8Array): number | null {
  if (envelope.length < OVERHEAD) return null;
  if (envelope[0] !== KEM_WRAP_VERSION || envelope[1] !== KEM_ID_MLKEM768) return null;
  const dv = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  if (dv.getUint16(2, true) !== CT_LEN) return null;
  const ptLen = dv.getUint32(4, true);
  return envelope.length === OVERHEAD + ptLen ? ptLen : null;
}

export function envelopeLen(plaintextLen: number): number {
  return OVERHEAD + plaintextLen;
}

/** Wrap `plaintext` to an ML-KEM-768 public key (1184 bytes). */
export async function wrapSecret(
  recipientPk: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  if (recipientPk.length !== EK_LEN) throw new Error(`public key must be ${EK_LEN} bytes`);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(recipientPk);
  const header = buildHeader(plaintext.length);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LEN));
  const keyBytes = deriveKey(sharedSecret, header);

  const aes = await crypto.subtle.importKey(
    "raw",
    keyBytes as unknown as BufferSource,
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce as unknown as BufferSource,
        additionalData: header as unknown as BufferSource,
      },
      aes,
      plaintext as unknown as BufferSource,
    ),
  );

  return concat([header, cipherText, nonce, sealed]);
}

/** Unwrap an envelope with the recipient ML-KEM-768 secret key. */
export async function unwrapSecret(
  recipientSk: Uint8Array,
  envelope: Uint8Array,
): Promise<Uint8Array> {
  const ptLen = envelopePlaintextLen(envelope);
  if (ptLen === null) throw new Error("not a valid kem_wrap v1 envelope");

  const header = envelope.subarray(0, HEADER_LEN);
  const cipherText = envelope.subarray(HEADER_LEN, HEADER_LEN + CT_LEN);
  const nonceOff = HEADER_LEN + CT_LEN;
  const nonce = envelope.subarray(nonceOff, nonceOff + NONCE_LEN);
  const sealed = envelope.subarray(nonceOff + NONCE_LEN);

  const sharedSecret = ml_kem768.decapsulate(cipherText, recipientSk);
  const keyBytes = deriveKey(sharedSecret, header);
  const aes = await crypto.subtle.importKey(
    "raw",
    keyBytes as unknown as BufferSource,
    "AES-GCM",
    false,
    ["decrypt"],
  );
  // TS 5.7 types subarray views as `Uint8Array<ArrayBufferLike>`; WebCrypto
  // wants `BufferSource`, so assert at the boundary.
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: nonce as unknown as BufferSource,
      additionalData: header as unknown as BufferSource,
    },
    aes,
    sealed as unknown as BufferSource,
  );
  return new Uint8Array(plaintext);
}

/** Move a wrapped secret to a new recipient without exposing it outside-process. */
export async function rewrapSecret(
  oldSk: Uint8Array,
  newPk: Uint8Array,
  envelope: Uint8Array,
): Promise<Uint8Array> {
  const plaintext = await unwrapSecret(oldSk, envelope);
  try {
    return await wrapSecret(newPk, plaintext);
  } finally {
    plaintext.fill(0);
  }
}

// ── Base64 helpers for JSON transport ────────────────────────────────────────

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
