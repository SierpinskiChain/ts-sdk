/**
 * Storage v2 erasure coding (Reed–Solomon over GF(256), poly 0x11d).
 *
 * Mirrors `zig/src/core/storage_v2_vectors.json` (`erasure`):
 *
 * - The generator matrix is systematic: data rows `r < k` are unit vectors
 *   `e_r`; parity rows `r >= k` are Vandermonde `[x_r^0 … x_r^{k-1}]` where
 *   the parity row number `r` (over all `n = k + p` rows) is the evaluation
 *   point, i.e. `x_r = r`.
 * - A data shard is `data[i]`; parity shard `p_i` is row `k + i` times the data.
 * - Decoding inverts the `k × k` sub-matrix of the present shard rows.
 *
 * `gfMul(a, b)` is a branchless-feeling Russian-peasant multiply; `gfInv(a)`
 * is `a^254` (Fermat in GF(256)), `xpow(x, c)` is the Vandermonde power.
 */

/** GF(256) irreducible polynomial x^8 + x^4 + x^3 + x^2 + 1. */
const GF_POLY = 0x11d;

/** Multiply two GF(256) elements modulo `GF_POLY`. */
export function gfMul(a: number, b: number): number {
  let result = 0;
  let x = a & 0xff;
  let y = b & 0xff;
  while (y > 0) {
    if (y & 1) result ^= x;
    y >>= 1;
    x <<= 1;
    if (x & 0x100) x ^= GF_POLY;
  }
  return result & 0xff;
}

/** Multiplicative inverse in GF(256) (`a^254`), 0 if `a == 0`. */
export function gfInv(a: number): number {
  if ((a & 0xff) === 0) return 0;
  return xpow(a, 254);
}

/** `x^exp` in GF(256) via repeated multiply; `exp` is a non-negative integer. */
export function xpow(x: number, exp: number): number {
  let result = 1;
  let base = x & 0xff;
  let e = exp;
  while (e > 0) {
    if (e & 1) result = gfMul(result, base);
    base = gfMul(base, base);
    e >>= 1;
  }
  return result;
}

/** Systematic generator row `r` over `k` data columns. */
function generatorRow(r: number, k: number): number[] {
  if (r < k) {
    const row = new Array<number>(k).fill(0);
    row[r] = 1;
    return row;
  }
  // Vandermonde parity row with x_r = r.
  const row = new Array<number>(k);
  for (let c = 0; c < k; c += 1) row[c] = xpow(r, c);
  return row;
}

function xorInto(dst: Uint8Array, src: Uint8Array, coefficient: number): void {
  if (coefficient === 0) return;
  if (coefficient === 1) {
    for (let i = 0; i < dst.length; i += 1) dst[i] ^= src[i];
    return;
  }
  for (let i = 0; i < dst.length; i += 1) {
    dst[i] ^= gfMul(coefficient, src[i]);
  }
}

/**
 * Encode `k` equal-length data shards into `n = k + p` shards (the first `k`
 * are the data shards unchanged, the last `p` are parity).
 */
export function encodeShards(
  data: readonly Uint8Array[],
  k: number,
  p: number,
): Uint8Array[] {
  if (k < 1) throw new RangeError("k must be >= 1");
  if (p < 0) throw new RangeError("p must be >= 0");
  if (data.length !== k) {
    throw new RangeError(`expected ${k} data shards, got ${data.length}`);
  }
  const shardLen = data[0]!.length;
  for (let i = 0; i < k; i += 1) {
    if (data[i]!.length !== shardLen) {
      throw new RangeError("all data shards must have equal length");
    }
  }
  const out: Uint8Array[] = data.map((d) => Uint8Array.from(d));
  for (let r = 0; r < p; r += 1) {
    const parity = new Uint8Array(shardLen);
    const row = generatorRow(k + r, k);
    for (let c = 0; c < k; c += 1) xorInto(parity, data[c]!, row[c]!);
    out.push(parity);
  }
  return out;
}

/** Invert a non-singular GF(256) matrix via Gauss–Jordan elimination. */
function invertMatrix(matrix: readonly number[][]): number[][] {
  const n = matrix.length;
  const a: number[][] = matrix.map((row, i) => [
    ...row,
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    while (pivot < n && a[pivot]![col] === 0) pivot += 1;
    if (pivot === n) throw new RangeError("erasure: singular shard matrix");
    if (pivot !== col) {
      const tmp = a[col]!;
      a[col] = a[pivot]!;
      a[pivot] = tmp;
    }
    const inv = gfInv(a[col]![col]!);
    for (let j = 0; j < 2 * n; j += 1) {
      a[col]![j] = gfMul(a[col]![j]!, inv);
    }
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const factor = a[r]![col]!;
      if (factor === 0) continue;
      for (let j = 0; j < 2 * n; j += 1) {
        a[r]![j] ^= gfMul(factor, a[col]![j]!);
      }
    }
  }
  return a.map((row) => row.slice(n));
}

export interface IndexedShard {
  /** Shard index in `0..n-1` (0..k-1 data, k..k+p-1 parity). */
  index: number;
  /** Shard bytes; all supplied shards must have equal length. */
  data: Uint8Array;
}

/**
 * Reconstruct the `k` data shards from any `k` distinct shards in `shards`.
 *
 * Supplied shards past the first `k` distinct indices are ignored, so callers
 * can pass a superset (e.g. all surviving shards) when extra replicas exist.
 */
export function decodeShards(
  shards: readonly IndexedShard[],
  k: number,
): Uint8Array[] {
  if (k < 1) throw new RangeError("k must be >= 1");
  const byIndex = new Map<number, Uint8Array>();
  for (const shard of shards) {
    if (!byIndex.has(shard.index)) byIndex.set(shard.index, shard.data);
  }
  if (byIndex.size < k) {
    throw new RangeError(
      `erasure: need ${k} distinct shards to decode, got ${byIndex.size}`,
    );
  }
  const chosen = [...byIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, k);
  const shardLen = chosen[0]![1].length;
  for (const [, data] of chosen) {
    if (data.length !== shardLen) {
      throw new RangeError("all shards must have equal length");
    }
  }
  const matrix = chosen.map(([index]) => generatorRow(index, k));
  const inverse = invertMatrix(matrix);
  const out: Uint8Array[] = [];
  for (let r = 0; r < k; r += 1) {
    const dst = new Uint8Array(shardLen);
    for (let c = 0; c < k; c += 1) {
      xorInto(dst, chosen[c]![1], inverse[r]![c]!);
    }
    out.push(dst);
  }
  return out;
}

/** Shard length for an object of `byteLength` split across `k` data shards. */
export function shardSizeFor(byteLength: number, k: number): number {
  if (k < 1) throw new RangeError("k must be >= 1");
  return Math.max(1, Math.ceil(byteLength / k));
}

export interface EncodedObject {
  /** `k + p` equal-length shards, data first then parity. */
  shards: Uint8Array[];
  /** Length of each shard in bytes. */
  shardLen: number;
}

/**
 * Split `bytes` across `k` data shards (zero-padded, each `max(4, ceil((len+4) / k))`
 * bytes) and add `p` parity shards.
 *
 * A 4-byte big-endian length prefix is stored at the start of the payload so
 * `decodeObject` can trim the padding — the caller still keeps the object id
 * (which covers the ciphertext, not these shards).
 */
export function encodeObject(
  bytes: Uint8Array,
  k: number,
  p: number,
): EncodedObject {
  if (bytes.length > 0xffffffff) {
    throw new RangeError("object too large for a 4-byte length prefix");
  }
  const prefixed = new Uint8Array(4 + bytes.length);
  new DataView(prefixed.buffer).setUint32(0, bytes.length, false);
  prefixed.set(bytes, 4);

  // The 4-byte length prefix lives at the start of the payload, and every
  // shard must be able to carry the start of it; floor the shard length at 4
  // so `decodeObject` can always read the prefix back.
  const shardLen = Math.max(4, shardSizeFor(prefixed.length, k));
  const data: Uint8Array[] = [];
  for (let i = 0; i < k; i += 1) {
    const shard = new Uint8Array(shardLen);
    const start = i * shardLen;
    if (start < prefixed.length) {
      shard.set(prefixed.subarray(start, Math.min(start + shardLen, prefixed.length)));
    }
    data.push(shard);
  }
  const shards = encodeShards(data, k, p);
  return { shards, shardLen };
}

/**
 * Reconstruct and trim an object encoded by `encodeObject`.
 *
 * Supplied shards are verified to be equal-length; the reconstructed length
 * prefix must fit the shard payload, otherwise `RangeError` is thrown.
 */
export function decodeObject(
  shards: readonly IndexedShard[],
  k: number,
): Uint8Array {
  const data = decodeShards(shards, k);
  const shardLen = data[0]!.length;
  if (shardLen < 4) throw new RangeError("erasure: shard too small for length prefix");
  const prefixed = new Uint8Array(shardLen * k);
  for (let i = 0; i < k; i += 1) prefixed.set(data[i]!, i * shardLen);
  const declared = new DataView(prefixed.buffer).getUint32(0, false);
  if (declared > prefixed.length - 4) {
    throw new RangeError(
      `erasure: length prefix ${declared} exceeds payload ${prefixed.length - 4}`,
    );
  }
  return prefixed.slice(4, 4 + declared);
}
