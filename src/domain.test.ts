import { describe, test, expect } from "bun:test";
import {
  DOMAIN_PREFIX,
  DomainTag,
  SIG_VERSION_LEGACY,
  SIG_VERSION_V2,
  callerAuthPreimage,
  callerAuthSigningBytesLegacy,
  issuerIdFromPublicKey,
  tokenTransferPreimage,
  transferPreimage,
} from "./domain.js";
import {
  signCallerAuth,
  signTransaction,
  signingBytes,
  signingBytesV2,
  verifyTransaction,
} from "./wallet-transaction.js";
import { masterFromSeed, toAddress, toPublicKeyBytes, verify } from "./wallet-slip0010.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const KEY = masterFromSeed(new Uint8Array(64).fill(7));
const ADDRESS = toAddress(KEY);

describe("domain separation (v2)", () => {
  test("matches the Zig known-answer vector", () => {
    const pre = transferPreimage(709n, "alice0000001.sp", "bob000000001.sp", 1000n, 42n);
    expect(hex(pre)).toBe(
      "5350432f763201c5020000000000000f616c696365303030303030312e73700f626f623030303030303030312e7370e8030000000000002a00000000000000",
    );
  });

  test("binds chain id and sender", () => {
    const a = transferPreimage(7n, "alice0000001.sp", "bob000000001.sp", 100n, 1n);
    const b = transferPreimage(8n, "alice0000001.sp", "bob000000001.sp", 100n, 1n);
    expect(hex(a)).not.toBe(hex(b));
    expect(hex(a).startsWith(Buffer.from(DOMAIN_PREFIX).toString("hex"))).toBe(true);

    const c = tokenTransferPreimage(7n, "alice0000001.sp", "SRC", "bob000000001.sp", 5n, 1n);
    const d = tokenTransferPreimage(7n, "carol0000001.sp", "SRC", "bob000000001.sp", 5n, 1n);
    expect(hex(c)).not.toBe(hex(d));
    expect(c[DOMAIN_PREFIX.length]).toBe(DomainTag.tokenTransfer);
  });

  test("length prefixes keep field boundaries unambiguous", () => {
    const a = transferPreimage(7n, "ab", "c", 1n, 1n);
    const b = transferPreimage(7n, "a", "bc", 1n, 1n);
    expect(hex(a)).not.toBe(hex(b));
  });
});

describe("v2 transaction signing", () => {
  test("signs and verifies with chain id", () => {
    const tx = signTransaction(KEY, ADDRESS, "bob000000001.sp", 100n, 1n, {
      version: SIG_VERSION_V2,
      chainId: 7n,
    });
    expect(tx.sig_version).toBe(SIG_VERSION_V2);
    expect(verifyTransaction(tx, { chainId: 7n })).toBe(true);
    // Wrong chain id must not verify.
    expect(verifyTransaction(tx, { chainId: 8n })).toBe(false);
    expect(hex(signingBytesV2(7n, ADDRESS, "bob000000001.sp", 100n, 1n))).toBe(
      hex(transferPreimage(7n, ADDRESS, "bob000000001.sp", 100n, 1n)),
    );
  });

  test("defaults to legacy v1 for compatibility", () => {
    const tx = signTransaction(KEY, ADDRESS, "bob000000001.sp", 100n, 1n);
    expect(tx.sig_version).toBeUndefined();
    expect(verifyTransaction(tx)).toBe(true);
    // v1 signature must not validate as v2.
    expect(verifyTransaction({ ...tx, sig_version: SIG_VERSION_V2 }, { chainId: 0n })).toBe(false);
    expect(hex(signingBytes(ADDRESS, "bob000000001.sp", 100n, 1n)).length).toBe(46 * 2);
  });

  test("rejects a signature whose key does not own `from`", () => {
    const otherKey = masterFromSeed(new Uint8Array(64).fill(9));
    const otherAddress = toAddress(otherKey);
    const tx = signTransaction(KEY, otherAddress, "bob000000001.sp", 100n, 1n);
    expect(verifyTransaction(tx)).toBe(false);
  });
});

describe("caller auth signing", () => {
  test("signs a v2 caller-auth message the node can verify", () => {
    const principal = issuerIdFromPublicKey(toPublicKeyBytes(KEY));
    const ts = 1_700_000_000_000;
    const auth = signCallerAuth(KEY, "deployContract", principal, 5, {
      version: SIG_VERSION_V2,
      chainId: 7n,
      timestampMs: ts,
    });
    expect(auth.caller_sig_version).toBe(SIG_VERSION_V2);
    const msg = callerAuthPreimage(7n, "deployContract", principal, ts, 5n);
    expect(verify(Buffer.from(auth.caller_signature, "hex"), msg, toPublicKeyBytes(KEY))).toBe(true);
  });

  test("v1 caller-auth uses the 32-byte legacy layout", () => {
    const principal = 123456789n;
    const legacy = callerAuthSigningBytesLegacy("deployContract", principal, 1000, 1n);
    expect(legacy.length).toBe(32);
    const dv = new DataView(legacy.buffer, legacy.byteOffset, legacy.byteLength);
    expect(dv.getBigUint64(8, true)).toBe(principal);
    expect(dv.getBigUint64(16, true)).toBe(1000n);
    expect(dv.getBigUint64(24, true)).toBe(1n);
    expect(SIG_VERSION_LEGACY).toBe(1);
  });
});
