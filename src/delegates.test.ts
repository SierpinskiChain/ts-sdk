import { describe, test, expect } from "bun:test";
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";
import {
  MAX_GRANT_LIFETIME_MS,
  contractDelegateCallMessage,
  delegatePubkeyHash,
  deriveGrantId,
  encodeDelegateGrantOp,
  encodeDelegateRevokeOp,
} from "./delegates.js";

const OWNER = "1Am2JgpMyK9aGs4oe8kW5xQ6kr8XA5wtHRcahTvF1oSF.sp";

function u64At(buf: Uint8Array, pos: number): bigint {
  let out = 0n;
  for (let i = 7; i >= 0; i--) out = (out << 8n) | BigInt(buf[pos + i]);
  return out;
}

function u64le(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let x = v;
  for (let i = 0; i < 8; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

describe("delegated contract-write sessions", () => {
  test("delegate preimage matches the node's spc-contract-call-delegate-v1 string", () => {
    const msg = contractDelegateCallMessage(7, OWNER, "c.sp", "sendOne", "a|1|hi", 1700000000000, 9);
    expect(new TextDecoder().decode(msg)).toBe(
      `spc-contract-call-delegate-v1|7|${OWNER}|c.sp|sendOne|a|1|hi|1700000000000|9`,
    );
  });

  test("grant op layout matches families/delegates.zig", () => {
    const pk = new Uint8Array(32).fill(0x11);
    const contract = "8B7AaEZ6Dv9gSjRzGdtgBCBbJ9j7CnnHH5XKcsf7B5gD.sp";
    const method = "sendOne";
    const expiry = 1_000_000 + MAX_GRANT_LIFETIME_MS;
    const op = encodeDelegateGrantOp({
      owner: OWNER,
      delegatePubkey: pk,
      delegateAlg: 1,
      contract,
      method,
      expiryMs: expiry,
      maxUses: 5,
      grantNonce: 3,
    });

    const pkHash = blake3(pk);
    expect(bytesToHex(op.slice(0, 8))).toBe(bytesToHex(u64le(ownerU64(OWNER))));
    expect(bytesToHex(op.slice(8, 40))).toBe(bytesToHex(pkHash));
    expect(op[40]).toBe(1); // alg
    expect(op[41]).toBe(contract.length);
    expect(new TextDecoder().decode(op.slice(42, 42 + contract.length))).toBe(contract);
    const mpos = 42 + contract.length;
    expect(op[mpos]).toBe(method.length);
    expect(new TextDecoder().decode(op.slice(mpos + 1, mpos + 1 + method.length))).toBe(method);
    const epos = mpos + 1 + method.length;
    expect(u64At(op, epos)).toBe(BigInt(expiry));
    expect(u64At(op, epos + 8)).toBe(5n);
    expect(u64At(op, epos + 16)).toBe(3n);
    expect(op.length).toBe(epos + 24);
  });

  test("grant id derivation is stable and order-bound", () => {
    const pk = new Uint8Array(32).fill(0x11);
    const id = deriveGrantId(OWNER, pk, "c.sp", "sendOne");
    expect(id).toBe(deriveGrantId(OWNER, pk, "c.sp", "sendOne"));
    expect(id).not.toBe(deriveGrantId(OWNER, pk, "c.sp", "send"));
    expect(id).not.toBe(deriveGrantId(OWNER, pk, "c.spx", "sendOne"));
    expect(bytesToHex(delegatePubkeyHash(pk))).toBe(bytesToHex(blake3(pk)));
    // ids are non-zero
    expect(id).not.toBe(0n);
  });

  test("revoke op carries grant_id at [40..48]", () => {
    const op = encodeDelegateRevokeOp(OWNER, 0x1122334455667788n);
    expect(op.length).toBe(48);
    expect(u64At(op, 0)).toBe(ownerU64(OWNER));
    expect(u64At(op, 40)).toBe(0x1122334455667788n);
  });
});

/** Mirrors `address.toU64` (sierpinski-address-u64-v3) for test assertions. */
function ownerU64(address: string): bigint {
  const body = address.slice(0, 44);
  const domain = new TextEncoder().encode("sierpinski-address-u64-v3");
  const pre = new Uint8Array(domain.length + body.length);
  pre.set(domain, 0);
  pre.set(new TextEncoder().encode(body), domain.length);
  const d = blake3(pre);
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(d[i]);
  // d[0..8] little-endian: accumulate MSB-first as above gives the LE value.
  return v;
}
