/**
 * Post-quantum known-answer tests (P23-T2).
 *
 * These vectors are produced by the Zig implementation (`std.crypto.sign.mldsa`
 * and `std.crypto.kem.ml_kem`) and must match `@noble/post-quantum` byte for
 * byte. They pin:
 *   - ML-DSA-65 key generation from a 32-byte seed;
 *   - deterministic signing over a fixed message;
 *   - ML-KEM-768 key generation, deterministic encapsulation and the shared
 *     secret.
 *
 * Only SHA-256 digests of the artifacts are stored here (the raw artifacts are
 * 2–4 KB each); equal digests over the exact byte lengths prove byte equality.
 */
import { test, expect } from "bun:test";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

const MESSAGE = new TextEncoder().encode("sierpinski-pq-kat-v1");

function mldsaSeed(): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_, i) => i);
}

test("ML-DSA-65 KAT matches the Zig implementation", () => {
  const seed = mldsaSeed();
  const { secretKey, publicKey } = ml_dsa65.keygen(seed);
  const sig = ml_dsa65.sign(MESSAGE, secretKey, { extraEntropy: false });

  expect(publicKey.length).toBe(1952);
  expect(sig.length).toBe(3309);
  expect(bytesToHex(sha256(publicKey))).toBe(
    "d666806e11cee19a7c989f7445f90dd419cf4d2d51db8c0fdb4c0f0a542238c9",
  );
  expect(bytesToHex(sha256(sig))).toBe(
    "9b120996291d5629af4e8b83b9410f74e4f4ecca912b319d833478364398df66",
  );
  expect(ml_dsa65.verify(sig, MESSAGE, publicKey)).toBe(true);
});

test("ML-KEM-768 KAT matches the Zig implementation", () => {
  const seed = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
  const encSeed = Uint8Array.from({ length: 32 }, (_, i) => i ^ 0xa5);

  const { secretKey, publicKey } = ml_kem768.keygen(seed);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(publicKey, encSeed);

  expect(publicKey.length).toBe(1184);
  expect(cipherText.length).toBe(1088);
  expect(sharedSecret.length).toBe(32);
  expect(bytesToHex(sha256(publicKey))).toBe(
    "db4782927013b79c13111f87949d9c9d39ca8c25dd52155d98d6e7f2bad55087",
  );
  expect(bytesToHex(sha256(cipherText))).toBe(
    "d6eb2dbd05358a87e33906b1871fcf8f083b0866e1ee4f6d44df5bcbf92c19ee",
  );
  expect(bytesToHex(sha256(sharedSecret))).toBe(
    "a7dfa38db7ef16817d2bd3cd006a4a490e4d8e52345986e336641daa08044229",
  );
  expect(bytesToHex(ml_kem768.decapsulate(cipherText, secretKey))).toBe(
    bytesToHex(sharedSecret),
  );
});
