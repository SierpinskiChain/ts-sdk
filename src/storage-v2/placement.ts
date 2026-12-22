/**
 * Storage v2 placement + content addressing — pure, deterministic helpers.
 *
 * Mirrors `zig/src/core/storage_v2_vectors.json` (`hrw` + `shardId` objects):
 *
 * - `h = first 8 bytes of blake3(utf8("sierpinski-hrw-v1|" + keyHex + "|" + decimal(nodeId)))`
 *   interpreted as `u32_le(bytes[0..4]) * 2^32 + u32_le(bytes[4..8])` (the first
 *   4 bytes are the high word — this is the order the shared vectors use).
 * - `u = (h + 0.5) / 2^64`
 * - `w = capacity / totalCapacity`
 * - `score = round(w / -ln(u) * 1e9)` — signed integer, ties broken by lower node id.
 *   (Weighted rendezvous / exponential race: larger capacity → larger score.)
 *
 * Node ids and capacities are non-negative integers; `keyHex` is a 64-char hex
 * content hash (object id or shard id).
 */
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";

/** Default replication factor for a whole object. */
export const defaultK = 3;

/** Domain tag for the HRW score preimage. */
const HRW_DOMAIN = "sierpinski-hrw-v1";

/** Domain tag for the shard id preimage. */
const SHARD_DOMAIN = "sierpinski-shard-v1";

const UTF8 = new TextEncoder();
/** 2^64, exactly representable as a double. */
const TWO_POW_64 = 18446744073709551616;

export interface PlacementNode {
  /** Node id (non-negative integer). */
  id: number;
  /** Advertised capacity in bytes (or relative weight); non-negative. */
  capacity: number;
  /** Pyramid set label for set-spread placement. Omitted/0 → the node is its
   * own set (historical top-k behaviour). */
  set?: number;
}

interface ScoredNode {
  id: number;
  score: number;
  set: number;
}

/**
 * Weighted rendezvous (HRW) placement for `keyHex`.
 *
 * @param keyHex content hash — object id (whole-object replication) or shard
 *   id (per-shard placement), 64-char lowercase hex.
 * @param nodes  active provider set with advertised capacities.
 * @param k      number of distinct holders to return.
 * @returns the top `k` node ids, best score first; ties broken by lower id.
 */
export function placementFor(
  keyHex: string,
  nodes: readonly PlacementNode[],
  k: number,
): number[] {
  if (nodes.length === 0 || k <= 0) return [];
  const totalCapacity = nodes.reduce(
    (sum, node) => sum + (Number.isFinite(node.capacity) ? node.capacity : 0),
    0,
  );
  if (totalCapacity <= 0) return [];

  const scored: ScoredNode[] = nodes.map((node) => {
    const preimage = `${HRW_DOMAIN}|${keyHex}|${node.id}`;
    const digest = blake3(UTF8.encode(preimage));
    // First 8 bytes as u64: `u32_le(digest[0..4]) * 2^32 + u32_le(digest[4..8])`.
    // The first word is the high half, matching `storage_v2_vectors.json`.
    const hi = digest[0] | (digest[1] << 8) | (digest[2] << 16) | (digest[3] << 24);
    const lo = digest[4] | (digest[5] << 8) | (digest[6] << 16) | (digest[7] << 24);
    const h = (hi >>> 0) * 4294967296 + (lo >>> 0);
    const u = (h + 0.5) / TWO_POW_64;
    const w = node.capacity / totalCapacity;
    const score = Math.round((w / -Math.log(u)) * 1e9);
    const set = node.set !== undefined && node.set !== 0 ? node.set : node.id;
    return { id: node.id, score, set };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id - b.id;
  });

  // Set-spread: pass 1 takes one holder per distinct set (best score first);
  // pass 2 fills any remaining slots from the rest (distinct nodes) by score.
  // Unlabelled providers (set = own id) are each their own set → plain top-k.
  const want = Math.min(k, scored.length);
  const chosen: number[] = [];
  const usedSets = new Set<number>();
  for (const s of scored) {
    if (chosen.length >= want) break;
    if (usedSets.has(s.set)) continue;
    usedSets.add(s.set);
    chosen.push(s.id);
  }
  if (chosen.length < want) {
    const chosenSet = new Set(chosen);
    for (const s of scored) {
      if (chosen.length >= want) break;
      if (chosenSet.has(s.id)) continue;
      chosenSet.add(s.id);
      chosen.push(s.id);
    }
  }
  return chosen;
}

/**
 * Shard id for shard `index` of `objectIdHex`:
 * `hex(blake3(utf8("sierpinski-shard-v1|" + objectIdHex + "|" + decimal(index))))`.
 */
export function shardId(objectIdHex: string, index: number): string {
  return bytesToHex(
    blake3(UTF8.encode(`${SHARD_DOMAIN}|${objectIdHex}|${index}`)),
  );
}

/** Content-addressed object id: lowercase hex of `blake3(bytes)`. */
export function objectId(bytes: Uint8Array): string {
  return bytesToHex(blake3(bytes));
}
