/**
 * Storage v2 client-side encryption (`mode: "client-key"`).
 *
 * A private object is sealed with AES-256-GCM under a key derived from the
 * caller's master key via HKDF-SHA256:
 *
 * ```
 * ciphertext = version(1) ‖ salt(16) ‖ iv(12) ‖ sealed ‖ tag(16)
 * derivedKey = HKDF-SHA256(ikm = masterKey, salt, info = "sierpinski.obj.v1")
 * ```
 *
 * The per-object random salt means the same plaintext sealed twice yields two
 * different ciphertexts → two different content-addressed object ids. The node
 * only ever sees the sealed bytes; keys never leave the client.
 *
 * HKDF is implemented with `@noble/hashes` (pure JS, the SDK already depends
 * on it); AEAD uses WebCrypto (`globalThis.crypto.subtle`, present in browsers
 * and Bun/Node 20+), so no new dependency is introduced.
 */
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

/** Format version byte. */
export const OBJECT_ENVELOPE_VERSION = 1;

/** HKDF info string for per-object key derivation. */
export const OBJECT_KEY_INFO = "sierpinski.obj.v1";

const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** Header size ahead of the sealed body: version + salt + iv. */
export const OBJECT_ENVELOPE_HEADER_BYTES = 1 + SALT_BYTES + IV_BYTES;

const UTF8 = new TextEncoder();

/**
 * Copy bytes into an `ArrayBuffer`-backed view. TS 5.9's DOM lib types
 * `BufferSource` as `ArrayBufferView<ArrayBuffer>`, while a `Uint8Array`
 * parameter can be backed by `ArrayBufferLike` (e.g. `SharedArrayBuffer`).
 */
function bufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) {
    throw new Error("WebCrypto SubtleCrypto is unavailable in this runtime");
  }
  return s;
}

/**
 * Derive the 32-byte AES-256-GCM object key from `masterKey` and `salt`
 * (HKDF-SHA256 with info `"sierpinski.obj.v1"`).
 */
export function deriveObjectKey(masterKey: Uint8Array, salt: Uint8Array): Uint8Array {
  return hkdf(sha256, masterKey, salt, UTF8.encode(OBJECT_KEY_INFO), KEY_BYTES);
}

/**
 * Seal `plaintext` under `masterKey` (any length; HKDF accepts it as IKM).
 *
 * Returns the full envelope body (`version ‖ salt ‖ iv ‖ sealed ‖ tag`) as
 * `ciphertext` and the random 16-byte `salt` separately for callers that want
 * to keep it.
 */
export async function encryptObject(
  plaintext: Uint8Array,
  masterKey: Uint8Array,
): Promise<{ ciphertext: Uint8Array; salt: Uint8Array }> {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const keyBytes = deriveObjectKey(masterKey, salt);
  const key = await subtle().importKey("raw", bufferSource(keyBytes), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  const sealed = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv: bufferSource(iv), tagLength: 128 },
      key,
      bufferSource(plaintext),
    ),
  );
  const ciphertext = new Uint8Array(OBJECT_ENVELOPE_HEADER_BYTES + sealed.length);
  ciphertext[0] = OBJECT_ENVELOPE_VERSION;
  ciphertext.set(salt, 1);
  ciphertext.set(iv, 1 + SALT_BYTES);
  ciphertext.set(sealed, OBJECT_ENVELOPE_HEADER_BYTES);
  return { ciphertext, salt };
}

/** Whether `bytes` starts with a well-formed header (version + salt + iv). */
export function looksLikeObjectEnvelope(bytes: Uint8Array): boolean {
  return (
    bytes.length >= OBJECT_ENVELOPE_HEADER_BYTES + TAG_BYTES &&
    bytes[0] === OBJECT_ENVELOPE_VERSION
  );
}

/**
 * Open an object sealed by `encryptObject`. Throws if the header is malformed,
 * the master key is wrong, or the tag does not verify.
 */
export async function decryptObject(
  ciphertext: Uint8Array,
  masterKey: Uint8Array,
): Promise<Uint8Array> {
  if (!looksLikeObjectEnvelope(ciphertext)) {
    throw new Error("storage-v2: not a client-key object envelope");
  }
  if (ciphertext[0] !== OBJECT_ENVELOPE_VERSION) {
    throw new Error(`storage-v2: unsupported object envelope version ${ciphertext[0]}`);
  }
  const salt = ciphertext.subarray(1, 1 + SALT_BYTES);
  const iv = ciphertext.subarray(1 + SALT_BYTES, OBJECT_ENVELOPE_HEADER_BYTES);
  const sealed = ciphertext.subarray(OBJECT_ENVELOPE_HEADER_BYTES);
  const keyBytes = deriveObjectKey(masterKey, salt);
  const key = await subtle().importKey("raw", bufferSource(keyBytes), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  try {
    const clear = await subtle().decrypt(
      { name: "AES-GCM", iv: bufferSource(iv), tagLength: 128 },
      key,
      bufferSource(sealed),
    );
    return new Uint8Array(clear);
  } catch (error) {
    const err = new Error("storage-v2: object decryption failed");
    (err as Error & { cause?: unknown }).cause = error;
    throw err;
  }
}
