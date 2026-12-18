import { describe, test, expect } from "bun:test";
import { toAddress, toAddressV2, pubkeyToAddressV1, pubkeyToAddressV2, addressAliases, addressVersionOf, toAddressVersioned, isValidAddress, V2_ADDRESS_LEN } from "./wallet-slip0010.js";
import { verifyTransaction } from "./wallet-transaction.js";

// Deterministic key from a fixed seed, shared with the Zig node KAT.
const seed = new Uint8Array(32);
for (let i = 0; i < 32; i++) seed[i] = i;

// Mirrors `masterFromSeed`/`derivePath` usage elsewhere: the KAT key is the
// master key of `seed`, so derive it through the same public helpers.
import { masterFromSeed, toPublicKeyBytes } from "./wallet-slip0010.js";

describe("address v2 (128-bit, dual-accept)", () => {
  const key = masterFromSeed(seed);

  test("v2 is 22 Base58 chars + .sp", () => {
    const addr = toAddressV2(key);
    expect(addr.endsWith(".sp")).toBe(true);
    expect(addr.length).toBe(V2_ADDRESS_LEN + 3);
    expect(isValidAddress(addr)).toBe(true);
  });

  test("v1 remains 12 chars + .sp", () => {
    const addr = toAddress(key);
    expect(addr.length).toBe(15);
    expect(isValidAddress(addr)).toBe(true);
  });

  test("suffix-less bodies are rejected", () => {
    expect(isValidAddress("DsjCjoYEQ5qd")).toBe(false);
  });

  test("versioned selector", () => {
    expect(toAddressVersioned(key, 1)).toBe(toAddress(key));
    expect(toAddressVersioned(key, 2)).toBe(toAddressV2(key));
  });

  test("aliases derive both widths from the same pubkey", () => {
    const pubkey = toPublicKeyBytes(key);
    const aliases = addressAliases(pubkey);
    expect(aliases.v1).toBe(toAddress(key));
    expect(aliases.v2).toBe(toAddressV2(key));
    expect(pubkeyToAddressV1(pubkey)).toBe(aliases.v1);
    expect(pubkeyToAddressV2(pubkey)).toBe(aliases.v2);
    // Different encodings, same key: both valid, one per width.
    expect(aliases.v1).not.toBe(aliases.v2);
    expect(isValidAddress(aliases.v1)).toBe(true);
    expect(isValidAddress(aliases.v2)).toBe(true);
  });

  test("addressVersionOf distinguishes widths and rejects junk", () => {
    expect(addressVersionOf(toAddress(key))).toBe(1);
    expect(addressVersionOf(toAddressV2(key))).toBe(2);
    expect(addressVersionOf("not-an-address")).toBeNull();
  });

  test("cross-language KAT matches the Zig implementation", () => {
    // `address.pubkeyToAddressV2` in the Zig node, for pubkey[i] = i.
    // This locks node/SDK parity for the wide address derivation.
    const raw = new Uint8Array(32);
    for (let i = 0; i < 32; i++) raw[i] = i;
    expect(pubkeyToAddressV2(raw)).toBe("6twJ7NGdpFm73sgy4jbmtp.sp");
    expect(toPublicKeyBytes(key).length).toBe(32);
  });
});

import { HdWallet } from "./wallet-core.js";
import { verifyTransferPq, PQ_ALG } from "./wallet-pq.js";

describe("HdWallet address version", () => {
  test("defaults to v3 hybrid PQ and signs from the same address", () => {
    const w = HdWallet.fromEntropy(new Uint8Array(16).fill(7));
    expect(w.addressVersion).toBe(3);
    const addr = w.address(0);
    expect(addr.length).toBe(47);
    expect(addr.endsWith(".sp")).toBe(true);
    expect(isValidAddress(addr)).toBe(true);

    const signed = w.sign(0, w.address(1), 1000n);
    expect(signed.from).toBe(addr);
    expect(signed.sig_version).toBe(3);
    expect(signed.alg).toBe(PQ_ALG.hybridEd25519Mldsa65);
    expect(signed.signature.length).toBe((64 + 3309) * 2);
    expect(verifyTransferPq(signed as never)).toBe(true);
  });

  test("v1 can still be requested explicitly", () => {
    const w = HdWallet.fromEntropy(new Uint8Array(16).fill(7), 1);
    expect(w.addressVersion).toBe(1);
    expect(w.address(0).length).toBe(15);
    expect(isValidAddress(w.address(0))).toBe(true);
    expect(w.sign(0, w.address(1), 1000n).from).toBe(w.address(0));
  });

  test("sign(..., { version: 2, chainId }) produces a chain-bound v2 signature", () => {
    const w = HdWallet.fromEntropy(new Uint8Array(16).fill(7), 2);
    const signed = w.sign(0, w.address(1), 1000n, { version: 2, chainId: 2n });
    expect(signed.sig_version).toBe(2);
    // Verifies only against the same chain id.
    expect(verifyTransaction(signed, { chainId: 2n })).toBe(true);
    expect(verifyTransaction(signed, { chainId: 3n })).toBe(false);
  });

  test("sign without options stays legacy on a v2 wallet", () => {
    const w = HdWallet.fromEntropy(new Uint8Array(16).fill(7), 2);
    const signed = w.sign(0, w.address(1), 1000n);
    expect(signed.sig_version).toBeUndefined();
    expect(verifyTransaction(signed)).toBe(true);
  });
});
