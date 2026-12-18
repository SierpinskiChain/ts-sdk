import { describe, expect, test } from "bun:test";
import {
  base64ToBytes,
  bytesToBase64,
  envelopePlaintextLen,
  generateKemKeyPair,
  rewrapSecret,
  unwrapSecret,
  wrapSecret,
} from "./kem-wrap.js";

const secret = new TextEncoder().encode("mpc-share|kyc-dek|escrow-attachment");

describe("ML-KEM at-rest wrapping", () => {
  test("round-trips a secret", async () => {
    const recipient = generateKemKeyPair(new Uint8Array(64).fill(7));
    const env = await wrapSecret(recipient.publicKey, secret);
    expect(envelopePlaintextLen(env)).toBe(secret.length);
    const out = await unwrapSecret(recipient.secretKey, env);
    expect(new TextDecoder().decode(out)).toBe("mpc-share|kyc-dek|escrow-attachment");
  });

  test("wrong key and tampering fail closed", async () => {
    const recipient = generateKemKeyPair(new Uint8Array(64).fill(8));
    const other = generateKemKeyPair(new Uint8Array(64).fill(9));
    const env = await wrapSecret(recipient.publicKey, secret);

    await expect(unwrapSecret(other.secretKey, env)).rejects.toBeDefined();

    const tampered = Uint8Array.from(env);
    tampered[env.length - 1] ^= 0x01;
    await expect(unwrapSecret(recipient.secretKey, tampered)).rejects.toBeDefined();

    const badHeader = Uint8Array.from(env);
    badHeader[0] = 2;
    expect(envelopePlaintextLen(badHeader)).toBeNull();
    await expect(unwrapSecret(recipient.secretKey, badHeader)).rejects.toBeDefined();
  });

  test("rewraps to a new recipient", async () => {
    const oldKp = generateKemKeyPair(new Uint8Array(64).fill(0x11));
    const newKp = generateKemKeyPair(new Uint8Array(64).fill(0x22));
    const env = await wrapSecret(oldKp.publicKey, secret);

    const moved = await rewrapSecret(oldKp.secretKey, newKp.publicKey, env);
    await expect(unwrapSecret(oldKp.secretKey, moved)).rejects.toBeDefined();
    const out = await unwrapSecret(newKp.secretKey, moved);
    expect(new TextDecoder().decode(out)).toBe("mpc-share|kyc-dek|escrow-attachment");
  });

  test("base64 helpers round-trip binary", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(Array.from(base64ToBytes(bytesToBase64(bytes)))).toEqual(Array.from(bytes));
  });
});
