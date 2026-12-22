import { describe, test, expect } from "bun:test";
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";
import {
  MAX_GRANT_LIFETIME_MS,
  STORAGE_DELEGATE_SCOPE,
  contractDelegateCallMessage,
  delegatePubkeyHash,
  deriveGrantId,
  encodeDelegateGrantOp,
  encodeDelegateRevokeOp,
  storageDelegateArgsDelete,
  storageDelegateArgsPut,
  storageDelegateCallMessage,
  storageShardsDigestHex,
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

describe("storage delegate scope", () => {
  test("storage preimage matches the node's spc-storage-delegate-v1 string", () => {
    const msg = storageDelegateCallMessage(7, OWNER, "storagePut", "put|id|1|0|0|o|d", 1700000000000, 5);
    expect(new TextDecoder().decode(msg)).toBe(
      `spc-storage-delegate-v1|7|${OWNER}|storagePut|put|id|1|0|0|o|d|1700000000000|5`,
    );
  });

  test("scope sentinel is the literal \"storage\" (not a .sp address)", () => {
    expect(STORAGE_DELEGATE_SCOPE).toBe("storage");
  });

  test("shards digest is independent of chunking for one shard and binds length", () => {
    const a = new Uint8Array([1, 2, 3]);
    const d1 = storageShardsDigestHex([a]);
    expect(d1).toBe(storageShardsDigestHex([new Uint8Array([1, 2, 3])]));
    expect(d1).not.toBe(storageShardsDigestHex([new Uint8Array([1, 2])]));
  });

  test("storagePut args are canonical and change with the payload", () => {
    const shards = [new Uint8Array([104, 105])];
    const id = "a".repeat(64);
    const a1 = storageDelegateArgsPut({ idHex: id, k: 1, p: 0, pinned: false, owner: OWNER, shards });
    expect(a1).toBe(`put|${id}|1|0|0|${OWNER}|${storageShardsDigestHex(shards)}`);
    const a2 = storageDelegateArgsPut({ idHex: id, k: 1, p: 0, pinned: true, owner: OWNER, shards });
    expect(a2).not.toBe(a1); // pin flips the canonical arg
    const a3 = storageDelegateArgsPut({ idHex: id, k: 1, p: 0, pinned: false, owner: OWNER, shards: [new Uint8Array([104, 106])] });
    expect(a3).not.toBe(a1); // payload digest changes
  });

  test("storageDelete args are canonical", () => {
    const id = "b".repeat(64);
    expect(storageDelegateArgsDelete(id)).toBe(`del|${id}`);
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
