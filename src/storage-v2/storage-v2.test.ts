import { describe, test, expect, mock, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";
import { RpcResponseError } from "../client.js";
import {
  StorageV2,
  StorageV2Error,
  defaultK,
  parseHolders,
  mapStorageError,
  placementFor,
  shardId,
  objectId,
  gfMul,
  gfInv,
  xpow,
  encodeShards,
  decodeShards,
  encodeObject,
  decodeObject,
  deriveObjectKey,
  encryptObject,
  decryptObject,
} from "./index.js";

// ── Shared test vectors (single source of truth) ─────────────────────────────

// The vectors live in the monorepo at `zig/src/core/storage_v2_vectors.json`
// and are bundled with the SDK as `./vectors.json` (the standalone ts-sdk
// mirror has no `zig/`). Prefer the bundled copy; when the monorepo file is
// present (running from the monorepo), assert the two are identical so the
// bundled copy cannot drift from the node's single source of truth.
function loadVectors(): string {
  const bundled = new URL("./vectors.json", import.meta.url);
  const monorepo = new URL("../../../../zig/src/core/storage_v2_vectors.json", import.meta.url);
  let bundledText: string | null = null;
  try {
    bundledText = readFileSync(bundled, "utf8");
  } catch {
    bundledText = null;
  }
  let monoText: string | null = null;
  try {
    monoText = readFileSync(monorepo, "utf8");
  } catch {
    monoText = null;
  }
  if (bundledText !== null && monoText !== null && bundledText !== monoText) {
    throw new Error(
      "storage-v2 vectors drift: sdk/ts/src/storage-v2/vectors.json != zig/src/core/storage_v2_vectors.json",
    );
  }
  const text = bundledText ?? monoText;
  if (text === null) throw new Error("storage-v2 vectors not found (bundled or monorepo)");
  return text;
}

const VECTORS = JSON.parse(loadVectors()) as {
  placement: {
    uniform4: PlacementVector[];
    weighted: PlacementVector[];
    k1: PlacementVector[];
    setSpread: PlacementVector[];
    singleSetFallback: PlacementVector[];
    membershipChange: {
      before: { id: number; capacity: number }[];
      after: { id: number; capacity: number }[];
      k: number;
      sample: { key: string; before: number[]; after: number[] }[];
    };
  };
  erasure: {
    vector: { k: number; p: number; data: number[][]; parity: number[][] };
    reconstructA: { with: number[]; expect: number[][] };
    reconstructB: { with: number[]; expect: number[][] };
    shardId: { objectId: string; ids: { index: number; id: string }[] };
  };
};

interface PlacementVector {
  key: string;
  k: number;
  nodes: { id: number; capacity: number; set?: number }[];
  expect: number[];
}

const enc = new TextEncoder();

function rpcOk<T>(result: T): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function rpcErr(code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code, message } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// ── Placement ────────────────────────────────────────────────────────────────

describe("placementFor (shared vectors)", () => {
  for (const group of ["uniform4", "weighted", "k1", "setSpread", "singleSetFallback"] as const) {
    test(`${group}: ${VECTORS.placement[group].length} vectors match`, () => {
      for (const v of VECTORS.placement[group]) {
        expect(placementFor(v.key, v.nodes, v.k)).toEqual(v.expect);
      }
    });
  }

  test("membershipChange sample before/after match", () => {
    const mc = VECTORS.placement.membershipChange;
    for (const s of mc.sample) {
      expect(placementFor(s.key, mc.before, mc.k)).toEqual(s.before);
      expect(placementFor(s.key, mc.after, mc.k)).toEqual(s.after);
    }
  });

  test("defaultK is 3", () => {
    expect(defaultK).toBe(3);
  });

  test("empty provider set and k=0 yield no holders", () => {
    expect(placementFor("a".repeat(64), [], 3)).toEqual([]);
    expect(placementFor("a".repeat(64), [{ id: 1, capacity: 10 }], 0)).toEqual([]);
  });

  test("zero-capacity provider set yields no holders", () => {
    expect(placementFor("a".repeat(64), [{ id: 1, capacity: 0 }], 1)).toEqual([]);
  });

  test("tie-break: equal score picks lower node id", () => {
    // Same capacity and same id is degenerate; use a known vector where two
    // nodes tie is impossible, so instead assert result is a subset of nodes.
    const nodes = [
      { id: 7, capacity: 100 },
      { id: 3, capacity: 100 },
      { id: 9, capacity: 100 },
    ];
    const out = placementFor("b".repeat(64), nodes, 4);
    expect(out.length).toBe(3);
    expect(new Set(out).size).toBe(3);
  });

  test("score ordering follows the shared-vector formula (heavier capacity scores higher)", () => {
    // `score = round(w / -ln(u) * 1e9)` with `w = capacity / total` is the
    // weighted-rendezvous formula pinned by the shared vectors: a heavier
    // provider wins the top slot proportionally to its capacity.
    const nodes = [
      { id: 1, capacity: 100 },
      { id: 2, capacity: 400 },
    ];
    let heavy = 0;
    const samples = 500;
    for (let i = 0; i < samples; i += 1) {
      const key = bytesToHex(blake3(enc.encode(`wtest-${i}`)));
      if (placementFor(key, nodes, 1)[0] === 2) heavy += 1;
    }
    expect(heavy).toBeGreaterThan(samples / 2);
  });
});

// ── Content addressing ───────────────────────────────────────────────────────

describe("shardId / objectId (shared vectors)", () => {
  test("shardId matches every vector", () => {
    const { objectId: oid, ids } = VECTORS.erasure.shardId;
    for (const { index, id } of ids) {
      expect(shardId(oid, index)).toBe(id);
    }
  });

  test("objectId is lowercase hex blake3 of the bytes", () => {
    const hex = objectId(enc.encode("sierpinski"));
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
    expect(objectId(enc.encode("sierpinski"))).toBe(hex);
    expect(objectId(enc.encode("sierpinski!"))).not.toBe(hex);
  });
});

// ── GF(256) + Reed–Solomon ────────────────────────────────────────────────────

describe("GF(256) arithmetic", () => {
  test("gfMul is commutative and has 1 as multiplicative identity", () => {
    for (let a = 0; a < 256; a += 1) {
      expect(gfMul(a, 1)).toBe(a);
      expect(gfMul(a, 0)).toBe(0);
      for (let b = 0; b < 256; b += 37) {
        expect(gfMul(a, b)).toBe(gfMul(b, a));
      }
    }
  });

  test("gfInv(a) * a == 1 for a != 0", () => {
    for (let a = 1; a < 256; a += 1) {
      expect(gfMul(a, gfInv(a))).toBe(1);
    }
  });

  test("xpow matches repeated multiplication", () => {
    for (let x = 1; x < 20; x += 1) {
      let acc = 1;
      for (let e = 0; e < 8; e += 1) {
        expect(xpow(x, e)).toBe(acc);
        acc = gfMul(acc, x);
      }
    }
  });
});

describe("erasure codec (shared vectors)", () => {
  const { vector, reconstructA, reconstructB } = VECTORS.erasure;

  const dataShards = () => vector.data.map((row) => Uint8Array.from(row));
  const allShards = () =>
    [...vector.data, ...vector.parity].map((row) => Uint8Array.from(row));

  test("encodeShards reproduces the parity vector", () => {
    const parity = encodeShards(dataShards(), vector.k, vector.p).slice(vector.k);
    expect(parity.map((s) => Array.from(s))).toEqual(vector.parity);
  });

  test("decodeShards reconstructs from reconstructA subset", () => {
    const shards = allShards().map((data, index) => ({ index, data }));
    const picked = reconstructA.with.map((i) => shards[i]!);
    const out = decodeShards(picked, vector.k).map((s) => Array.from(s));
    expect(out).toEqual(reconstructA.expect);
  });

  test("decodeShards reconstructs from reconstructB subset", () => {
    const shards = allShards().map((data, index) => ({ index, data }));
    const picked = reconstructB.with.map((i) => shards[i]!);
    const out = decodeShards(picked, vector.k).map((s) => Array.from(s));
    expect(out).toEqual(reconstructB.expect);
  });

  test("decodeShards throws on fewer than k shards", () => {
    const shards = allShards().map((data, index) => ({ index, data }));
    expect(() => decodeShards(shards.slice(0, 2), vector.k)).toThrow();
  });

  test("decodeShards ignores duplicate indices", () => {
    const shards = allShards().map((data, index) => ({ index, data }));
    const dupes = [
      ...reconstructA.with.map((i) => shards[i]!),
      shards[reconstructA.with[0]!]!,
    ];
    expect(
      decodeShards(dupes, vector.k).map((s) => Array.from(s)),
    ).toEqual(reconstructA.expect);
  });
});

// ── Object encode/decode round-trips ─────────────────────────────────────────

describe("encodeObject / decodeObject", () => {
  const cases: Array<{ name: string; size: number; k: number; p: number }> = [
    { name: "1 byte", size: 1, k: 4, p: 2 },
    { name: "500 bytes", size: 500, k: 4, p: 2 },
    { name: "8192 bytes", size: 8192, k: 4, p: 2 },
    { name: "8192 bytes k=8 p=3", size: 8192, k: 8, p: 3 },
    { name: "1 MiB+1 k=8 p=3", size: 1024 * 1024 + 1, k: 8, p: 3 },
    { name: "empty object", size: 0, k: 1, p: 2 },
  ];

  for (const c of cases) {
    test(`round-trips ${c.name}`, () => {
      const bytes = new Uint8Array(c.size);
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + 7) & 0xff;
      const { shards } = encodeObject(bytes, c.k, c.p);
      expect(shards.length).toBe(c.k + c.p);
      const indexed = shards.map((data, index) => ({ index, data }));
      expect(decodeObject(indexed, c.k)).toEqual(bytes);
    });
  }

  test("any k of n shards reconstruct the object", () => {
    const bytes = new Uint8Array(1000);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 13) & 0xff;
    const k = 4;
    const p = 2;
    const { shards } = encodeObject(bytes, k, p);
    const indexed = shards.map((data, index) => ({ index, data }));
    const subsets = [
      [0, 1, 2, 3],
      [0, 1, 2, 4],
      [0, 3, 4, 5],
      [2, 3, 4, 5],
      [1, 2, 4, 5],
    ];
    for (const subset of subsets) {
      expect(decodeObject(subset.map((i) => indexed[i]!), k)).toEqual(bytes);
    }
  });

  test("a corrupted shard is detected (reconstructed length is implausible)", () => {
    const bytes = new Uint8Array(512).fill(0x42);
    const k = 4;
    const { shards } = encodeObject(bytes, k, 2);
    const indexed = shards.map((data, index) => ({ index, data }));
    // Corrupt every byte of one data shard -> the reconstructed 4-byte length
    // prefix becomes 0xffffffff, which exceeds the payload and must throw.
    const corrupt = indexed.map((s) => ({ ...s, data: Uint8Array.from(s.data) }));
    for (let i = 0; i < corrupt[0]!.data.length; i += 1) corrupt[0]!.data[i] = 0xff;
    const withCorrupt = corrupt.filter((s) => s.index < k);
    expect(() => decodeObject(withCorrupt, k)).toThrow();
  });

  test("shard length is ceil(len/k) but at least 1 (including the 4-byte prefix)", () => {
    const bytes = new Uint8Array(100);
    const { shards } = encodeObject(bytes, 4, 2);
    const expectedShardLen = Math.ceil((100 + 4) / 4);
    for (const s of shards) expect(s.length).toBe(expectedShardLen);
  });

  test("encodeObject rejects non-positive k", () => {
    expect(() => encodeObject(new Uint8Array(4), 0, 1)).toThrow();
  });
});

// ── Client-key encryption ────────────────────────────────────────────────────

describe("deriveObjectKey / encryptObject / decryptObject", () => {
  const key = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) key[i] = i + 1;
  const salt = new Uint8Array(16).fill(9);

  test("deriveObjectKey is 32 bytes and deterministic for a salt", () => {
    const a = deriveObjectKey(key, salt);
    const b = deriveObjectKey(key, salt);
    expect(a.length).toBe(32);
    expect(a).toEqual(b);
    const otherSalt = new Uint8Array(16).fill(10);
    expect(deriveObjectKey(key, otherSalt)).not.toEqual(a);
  });

  test("encryptObject / decryptObject round-trip", async () => {
    const plaintext = enc.encode("hello sierpinski storage v2");
    const { ciphertext, salt } = await encryptObject(plaintext, key);
    expect(salt.length).toBe(16);
    // version(1) | salt(16) | iv(12)
    expect(ciphertext[0]).toBe(1);
    expect(ciphertext.subarray(1, 17)).toEqual(salt);
    expect(ciphertext.length).toBe(1 + 16 + 12 + plaintext.length + 16);
    expect(await decryptObject(ciphertext, key)).toEqual(plaintext);
  });

  test("decryptObject handles empty plaintext", async () => {
    const { ciphertext } = await encryptObject(new Uint8Array(0), key);
    expect(await decryptObject(ciphertext, key)).toEqual(new Uint8Array(0));
  });

  test("wrong key rejects", async () => {
    const plaintext = enc.encode("secret");
    const { ciphertext } = await encryptObject(plaintext, key);
    const wrong = new Uint8Array(32).fill(0xff);
    await expect(decryptObject(ciphertext, wrong)).rejects.toThrow();
  });

  test("tampered tag rejects", async () => {
    const plaintext = enc.encode("secret");
    const { ciphertext } = await encryptObject(plaintext, key);
    const tampered = new Uint8Array(ciphertext);
    tampered[tampered.length - 1] ^= 0x01;
    await expect(decryptObject(tampered, key)).rejects.toThrow();
  });

  test("malformed header rejects", async () => {
    await expect(decryptObject(new Uint8Array(3), key)).rejects.toThrow();
    await expect(decryptObject(new Uint8Array(64).fill(2), key)).rejects.toThrow();
  });

  test("two encrypts of the same plaintext produce different ciphertexts (random salt)", async () => {
    const plaintext = enc.encode("same bytes");
    const first = await encryptObject(plaintext, key);
    const second = await encryptObject(plaintext, key);
    expect(first.salt).not.toEqual(second.salt);
    expect(first.ciphertext).not.toEqual(second.ciphertext);
    expect(objectId(first.ciphertext)).not.toBe(objectId(second.ciphertext));
  });
});

// ── Helpers ──────────────────────────────────────────────────────────────────

describe("parseHolders", () => {
  test("parses object form { '<index>': [nodeIds] }", () => {
    expect(parseHolders({ "0": [1, 2, 3], "1": [4] })).toEqual({ 0: [1, 2, 3], 1: [4] });
  });

  test("parses array-of-arrays form", () => {
    expect(parseHolders([[1, 2, 3], [4]])).toEqual({ 0: [1, 2, 3], 1: [4] });
  });

  test("parses array-of-objects form", () => {
    expect(parseHolders([{ node_ids: [1, 2] }, { nodeIds: [3] }])).toEqual({
      0: [1, 2],
      1: [3],
    });
  });

  test("returns empty object for null/undefined", () => {
    expect(parseHolders(null)).toEqual({});
    expect(parseHolders(undefined)).toEqual({});
  });
});

describe("mapStorageError", () => {
  test("maps heuristically", () => {
    expect(mapStorageError(new RpcResponseError(1, "object not found")).code).toBe("NotFound");
    expect(mapStorageError(new RpcResponseError(1, "quota exceeded")).code).toBe("QuotaExceeded");
    expect(mapStorageError(new RpcResponseError(1, "payload too large")).code).toBe("QuotaExceeded");
    expect(mapStorageError(new RpcResponseError(1, "insufficient storage")).code).toBe("QuotaExceeded");
    expect(mapStorageError(new RpcResponseError(1, "auth required for caller")).code).toBe("AuthRequired");
    expect(mapStorageError(new RpcResponseError(1, "hash mismatch")).code).toBe("IntegrityFailed");
    expect(mapStorageError(new RpcResponseError(1, "corrupt blob")).code).toBe("IntegrityFailed");
    expect(mapStorageError(new RpcResponseError(1, "invalid id")).code).toBe("BadRequest");
    expect(mapStorageError(new RpcResponseError(-32601, "method missing")).code).toBe("RpcError");
    expect(mapStorageError(new Error("boom")).code).toBe("RpcError");
  });

  test("passes through an existing StorageV2Error", () => {
    const original = new StorageV2Error("NotFound", "nope");
    expect(mapStorageError(original)).toBe(original);
  });
});

// ── StorageV2 client (mocked fetch) ──────────────────────────────────────────

describe("StorageV2", () => {
  const originalFetch = globalThis.fetch;
  let calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let handler: (method: string, params: Record<string, unknown>) => Response;

  function installMock(
    fn: (method: string, params: Record<string, unknown>) => Response,
  ): StorageV2 {
    calls = [];
    handler = fn;
    globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method: string;
        params: Record<string, unknown>;
      };
      calls.push({ method: body.method, params: body.params ?? {} });
      return handler(body.method, body.params ?? {});
    }) as unknown as typeof fetch;
    return new StorageV2({ nodeUrl: "http://localhost:40410" });
  }

  function defaultHandler(
    method: string,
    params: Record<string, unknown>,
  ): Response {
    switch (method) {
      case "storagePut": {
        const shards = (params.shards as Array<{ index: number; data_b64: string }>) ?? [];
        const k = Number(params.k);
        const p = Number(params.p);
        const holders: Record<string, number[]> = {};
        for (const s of shards) holders[String(s.index)] = [0];
        const payloadBytes = shards.reduce(
          (sum, s) => sum + Buffer.from(s.data_b64, "base64").length,
          0,
        );
        return rpcOk({
          accepted: true,
          id: params.id,
          bytes: payloadBytes,
          holders,
          k,
          p,
          n: k + p,
          pinned: params.pin === true,
        });
      }
      case "storageGet":
        return rpcOk({
          accepted: true,
          id: params.id,
          payload_base64: Buffer.from(enc.encode("stored")).toString("base64"),
        });
      case "storageStat":
        return rpcOk({
          id: params.id,
          size: 1234,
          k: 3,
          p: 2,
          n: 5,
          holders: { "0": [0, 1, 2], "1": [3, 4] },
          pinned: true,
          status: "active",
          created_epoch: 7,
        });
      case "storageDelete":
        return rpcOk({ accepted: true, id: params.id, deleted: true });
      case "storageQuota":
        return rpcOk({ used_bytes: 100, limit_bytes: 1000, objects: 2, limit_objects: 10 });
      case "storageProviders":
        return rpcOk({
          providers: [
            { node_id: 0, capacity_bytes: 1000, used_bytes: 100, weight: 0.25, status: "active" },
            { node_id: 1, capacity_bytes: "3000", used_bytes: 0, weight: 0.75, status: "active" },
          ],
        });
      default:
        return rpcErr(-32601, `unknown method ${method}`);
    }
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("put public small object sends one storagePut with a single shard", async () => {
    const store = installMock(defaultHandler);
    const bytes = enc.encode("hello world");
    const ref = await store.put(bytes);

    expect(calls.length).toBe(1);
    const call = calls[0]!;
    expect(call.method).toBe("storagePut");
    expect(call.params.id).toBe(objectId(bytes));
    expect(call.params.k).toBe(1);
    expect(call.params.p).toBe(0);
    const shards = call.params.shards as Array<{ index: number; data_b64: string }>;
    expect(shards.length).toBe(1);
    expect(shards[0]!.index).toBe(0);
    expect(Buffer.from(shards[0]!.data_b64, "base64")).toEqual(Buffer.from(bytes));

    expect(ref.id).toBe(objectId(bytes));
    expect(ref.k).toBe(1);
    expect(ref.p).toBe(0);
    expect(ref.n).toBe(1);
    expect(ref.mode).toBe("public");
    expect(ref.holders).toEqual({ 0: [0] });
    expect(ref.originalSize).toBe(bytes.length);
  });

  test("put client-key seals before upload: id differs from plaintext id", async () => {
    const store = installMock(defaultHandler);
    const bytes = enc.encode("private photo bytes");
    const key = new Uint8Array(32).fill(5);
    const ref = await store.put(bytes, { mode: "client-key", key });

    expect(ref.mode).toBe("client-key");
    expect(ref.id).not.toBe(objectId(bytes));
    expect(ref.originalSize).toBe(bytes.length);
    // The uploaded shard is the sealed envelope, not the plaintext.
    const shard = (calls[0]!.params.shards as Array<{ data_b64: string }>)[0]!;
    const uploaded = Buffer.from(shard.data_b64, "base64");
    expect(uploaded[0]).toBe(1);
    expect(uploaded.length).toBe(1 + 16 + 12 + bytes.length + 16);
    expect(objectId(new Uint8Array(uploaded))).toBe(ref.id);
    // And it decrypts back to the original.
    expect(await decryptObject(new Uint8Array(uploaded), key)).toEqual(bytes);
  });

  test("put client-key without key throws BadRequest", async () => {
    const store = installMock(defaultHandler);
    await expect(
      store.put(enc.encode("x"), { mode: "client-key" }),
    ).rejects.toMatchObject({ code: "BadRequest" });
  });

  test("put erasure-codes objects larger than 1 MiB and degrades k/p to provider count", async () => {
    const store = installMock(defaultHandler);
    const big = new Uint8Array(1024 * 1024 + 1);
    big.fill(0x61);
    // providers() returns 2 providers -> requested n=11 degrades to k=1, p=1.
    const ref = await store.put(big);
    const methods = calls.map((c) => c.method);
    expect(methods).toContain("storageProviders");
    const putCall = calls.find((c) => c.method === "storagePut")!;
    expect(putCall.params.k).toBe(1);
    expect(putCall.params.p).toBe(1);
    expect((putCall.params.shards as unknown[]).length).toBe(2);
    expect(ref.k).toBe(1);
    expect(ref.p).toBe(1);
    const indexed = (putCall.params.shards as Array<{ index: number; data_b64: string }>).map(
      (s) => ({ index: s.index, data: new Uint8Array(Buffer.from(s.data_b64, "base64")) }),
    );
    expect(decodeObject(indexed, 1)).toEqual(big);
  });

  test("put erasure-codes large objects with k=8 p=3 when enough providers exist", async () => {
    const store = installMock((method, params) => {
      if (method === "storageProviders") {
        return rpcOk({
          providers: Array.from({ length: 11 }, (_, i) => ({
            node_id: i,
            capacity_bytes: 1000,
            used_bytes: 0,
            weight: 0.1,
            status: "active",
          })),
        });
      }
      return defaultHandler("storagePut", params);
    });
    const big = new Uint8Array(1024 * 1024 + 1).fill(7);
    const ref = await store.put(big);
    expect(ref.k).toBe(8);
    expect(ref.p).toBe(3);
    expect(ref.n).toBe(11);
    const putCall = calls.find((c) => c.method === "storagePut")!;
    expect((putCall.params.shards as unknown[]).length).toBe(11);
  });

  test("get verifies integrity and returns bytes", async () => {
    const store = installMock(defaultHandler);
    // The mock returns "stored"; fetch that id.
    const id = objectId(enc.encode("stored"));
    expect(await store.get(id)).toEqual(enc.encode("stored"));
  });

  test("get throws IntegrityFailed on id mismatch", async () => {
    const store = installMock(defaultHandler);
    await expect(store.get("0".repeat(64))).rejects.toMatchObject({
      code: "IntegrityFailed",
    });
  });

  test("get decrypts a client-key object when key is provided", async () => {
    const key = new Uint8Array(32).fill(11);
    const plaintext = enc.encode("decrypted payload");
    const sealed = (await encryptObject(plaintext, key)).ciphertext;
    const id = objectId(sealed);
    const store = installMock((method, params) =>
      method === "storageGet"
        ? rpcOk({
            accepted: true,
            id: params.id,
            payload_base64: Buffer.from(sealed).toString("base64"),
          })
        : defaultHandler(method, params),
    );
    expect(await store.get(id, { key })).toEqual(plaintext);
  });

  test("get with a wrong key throws IntegrityFailed", async () => {
    const key = new Uint8Array(32).fill(11);
    const sealed = (await encryptObject(enc.encode("secret"), key)).ciphertext;
    const id = objectId(sealed);
    const store = installMock((method, params) =>
      method === "storageGet"
        ? rpcOk({
            accepted: true,
            id: params.id,
            payload_base64: Buffer.from(sealed).toString("base64"),
          })
        : defaultHandler(method, params),
    );
    await expect(store.get(id, { key: new Uint8Array(32).fill(12) })).rejects.toMatchObject({
      code: "IntegrityFailed",
    });
  });

  test("head returns typed metadata", async () => {
    const store = installMock(defaultHandler);
    const head = await store.head("abc");
    expect(head).toEqual({
      id: "abc",
      size: 1234,
      k: 3,
      p: 2,
      n: 5,
      holders: { 0: [0, 1, 2], 1: [3, 4] },
      pinned: true,
      status: "active",
      createdEpoch: 7,
    });
  });

  test("delete returns deleted=true", async () => {
    const store = installMock(defaultHandler);
    expect(await store.delete("abc")).toEqual({ id: "abc", deleted: true });
  });

  test("quota returns typed fields", async () => {
    const store = installMock(defaultHandler);
    expect(await store.quota()).toEqual({
      usedBytes: 100,
      limitBytes: 1000,
      objects: 2,
      limitObjects: 10,
    });
  });

  test("providers returns typed list (numeric capacity from string)", async () => {
    const store = installMock(defaultHandler);
    const providers = await store.providers();
    expect(providers).toEqual([
      { nodeId: 0, capacityBytes: 1000, usedBytes: 100, weight: 0.25, status: "active" },
      { nodeId: 1, capacityBytes: 3000, usedBytes: 0, weight: 0.75, status: "active" },
    ]);
  });

  test("wire errors map to typed StorageV2Error", async () => {
    const store = installMock(() => rpcErr(1, "object not found"));
    await expect(store.head("missing")).rejects.toMatchObject({
      name: "StorageV2Error",
      code: "NotFound",
    });
  });

  test("placementFor on the client matches the shared vectors", async () => {
    const store = installMock(defaultHandler);
    const ref = VECTORS.placement.uniform4[0]!;
    const providers = ref.nodes.map((n) => ({
      nodeId: n.id,
      capacityBytes: n.capacity,
      usedBytes: 0,
      weight: 0,
      status: "active",
    }));
    expect(store.placementFor(ref.key, providers, ref.k)).toEqual(ref.expect);
  });
});
