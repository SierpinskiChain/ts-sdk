/**
 * Client-side confidential pool: leaf sync, Merkle paths, witness building and
 * proof submission.
 *
 * The chain only publishes commitments, so a wallet:
 *   1. syncs leaves (`getPoolLeaves`),
 *   2. finds its own notes (index + value/rcm/owner/memo from its note store),
 *   3. rebuilds the tree locally and derives the two input paths,
 *   4. builds the statement/witness, and
 *   5. asks a prover (local `zk_prover`, or a delegated one) for a receipt.
 *
 * The hashing and encoding here must match `services/zk-sidecar/risc0/types`
 * exactly: Keccak-256 with single-byte domain tags and little-endian scalars.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, hexToBytes, randomBytes as nobleRandomBytes } from "@noble/hashes/utils";
import type { SierpinskiClient } from "./client.js";
import { unwrapSecret, wrapSecret } from "./kem-wrap.js";

export const DEPTH = 32;
export const INPUTS = 2;
export const OUTPUTS = 2;

export const MODE_TRANSFER = 0;
export const MODE_UNSHIELD = 1;
export const MODE_SHIELD = 2;
export const MODE_PRODUCT = 3;

const TAG_NOTE = 1;
const TAG_NODE = 2;
const TAG_NULLIFIER = 3;
const TAG_NK_PUB = 4;
const TAG_ADDRESS = 5;
const TAG_MEMO = 6;

const ZERO32 = new Uint8Array(32);

function concat(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function u64le(value: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

function u16le(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, true);
  return out;
}

function tagged(tag: number): Uint8Array {
  return new Uint8Array([tag]);
}

export function hashNote(
  tokenId: number | bigint,
  value: number | bigint,
  rcm: Uint8Array,
  owner: Uint8Array,
  memoHash: Uint8Array,
): Uint8Array {
  return keccak_256(concat(tagged(TAG_NOTE), u64le(tokenId), u64le(value), rcm, owner, memoHash));
}

export function hashNode(left: Uint8Array, right: Uint8Array): Uint8Array {
  return keccak_256(concat(tagged(TAG_NODE), left, right));
}

export function hashNullifier(nk: Uint8Array, cm: Uint8Array): Uint8Array {
  return keccak_256(concat(tagged(TAG_NULLIFIER), nk, cm));
}

export function nullifierPublicKey(nk: Uint8Array): Uint8Array {
  return keccak_256(concat(tagged(TAG_NK_PUB), nk));
}

export function shieldedAddress(nk: Uint8Array): Uint8Array {
  return keccak_256(concat(tagged(TAG_ADDRESS), nullifierPublicKey(nk)));
}

export function memoHash(memo: Uint8Array): Uint8Array {
  return keccak_256(concat(tagged(TAG_MEMO), u16le(memo.length), memo));
}

export function randomBytes32(): Uint8Array {
  return nobleRandomBytes(32);
}

// ── Merkle tree ──────────────────────────────────────────────────────────────

export interface MerkleTree {
  root: Uint8Array;
  path(index: number): { sibling: Uint8Array[]; bit: number[] };
}

/** Sparse tree over the published leaves; missing siblings are empty subtrees. */
export function buildTree(leaves: Uint8Array[], depth = DEPTH): MerkleTree {
  const empty: Uint8Array[] = new Array(depth + 1);
  empty[0] = ZERO32;
  for (let l = 1; l <= depth; l += 1) empty[l] = hashNode(empty[l - 1], empty[l - 1]);

  const levels: Map<number, Uint8Array>[] = [];
  levels[0] = new Map();
  leaves.forEach((leaf, i) => levels[0].set(i, leaf));

  for (let l = 0; l < depth; l += 1) {
    const cur = levels[l];
    const next = new Map<number, Uint8Array>();
    const keys = new Set<number>();
    for (const key of cur.keys()) keys.add(key >> 1);
    for (const parent of keys) {
      const left = cur.get(parent * 2) ?? empty[l];
      const right = cur.get(parent * 2 + 1) ?? empty[l];
      next.set(parent, hashNode(left, right));
    }
    levels[l + 1] = next;
  }

  const root = levels[depth].get(0) ?? empty[depth];

  return {
    root,
    path(index: number) {
      const sibling: Uint8Array[] = [];
      const bit: number[] = [];
      let idx = index;
      for (let l = 0; l < depth; l += 1) {
        const isRight = idx & 1;
        sibling.push(levels[l].get(idx ^ 1) ?? empty[l]);
        bit.push(isRight);
        idx >>= 1;
      }
      return { sibling, bit };
    },
  };
}

// ── Notes ────────────────────────────────────────────────────────────────────

export interface PlainNote {
  /** Leaf index in the pool. */
  index: number;
  value: bigint | number;
  rcm: Uint8Array;
  /** Shielded address (32 bytes). */
  owner: Uint8Array;
  memoHash: Uint8Array;
  /** Optional memo plaintext (≤128 bytes); when present `memoHash` is derived. */
  memo?: Uint8Array;
}

export interface OutputNote {
  value: bigint | number;
  rcm: Uint8Array;
  owner: Uint8Array;
  memoHash: Uint8Array;
  memo?: Uint8Array;
}

export interface StatementJson {
  mode: number;
  token_id: number;
  anchor: number[];
  fee: number;
  exit_amount: number;
  exit_recipient: number | bigint;
  nullifiers: number[][];
  commitments: number[][];
}

export interface WitnessJson {
  token_id: number;
  fee: number;
  in_value: number[];
  in_rcm: number[][];
  in_owner: number[][];
  in_memo_hash: number[][];
  out_value: number[];
  out_rcm: number[][];
  out_owner: number[][];
  out_memo_hash: number[][];
  nk: number[];
  sibling: number[][][];
  bit: number[][];
}

export interface ProofRequest {
  statement: StatementJson;
  witness: WitnessJson;
}

const toNum = (v: bigint | number): number => Number(v);

function memoHashOf(n: { memoHash?: Uint8Array; memo?: Uint8Array }): Uint8Array {
  if (n.memoHash) return n.memoHash;
  if (n.memo !== undefined) return memoHash(n.memo);
  throw new Error("note has neither a memo nor a memoHash");
}

function noteCommitment(tokenId: number | bigint, n: { value: bigint | number; rcm: Uint8Array; owner: Uint8Array; memoHash?: Uint8Array; memo?: Uint8Array }): Uint8Array {
  return hashNote(tokenId, n.value, n.rcm, n.owner, memoHashOf(n));
}

/** Build a 2-in/2-out witness from two known input notes and two outputs. */
export function buildTransferWitness(params: {
  tokenId: number;
  fee?: bigint | number;
  nk: Uint8Array;
  inputs: [PlainNote, PlainNote];
  outputs: [OutputNote, OutputNote];
  leaves: Uint8Array[];
  /** When set, this leg is bound to an atomic product bundle. */
  productId?: number;
}): ProofRequest {
  const fee = params.fee ?? 0;
  const tree = buildTree(params.leaves);
  const address = shieldedAddress(params.nk);
  const productId = params.productId ?? 0;
  if (params.productId !== undefined && productId === 0) {
    throw new Error("productId must be non-zero");
  }

  for (const input of params.inputs) {
    const cm = noteCommitment(params.tokenId, input);
    const leaf = params.leaves[input.index];
    if (!leaf || bytesToHex(leaf) !== bytesToHex(cm)) {
      throw new Error("input note does not match the leaf at its index");
    }
    if (bytesToHex(input.owner) !== bytesToHex(address)) {
      throw new Error("input note is not owned by this nullifier key");
    }
  }

  const siblings = params.inputs.map((i) => tree.path(i.index));
  const nullifiers = params.inputs.map((i) =>
    hashNullifier(params.nk, noteCommitment(params.tokenId, i)).slice(),
  );

  const statement: StatementJson = {
    mode: productId === 0 ? MODE_TRANSFER : MODE_PRODUCT,
    token_id: params.tokenId,
    anchor: Array.from(tree.root),
    fee: toNum(fee),
    exit_amount: 0,
    exit_recipient: productId,
    nullifiers: nullifiers.map((n) => Array.from(n)),
    commitments: params.outputs.map((o) => Array.from(noteCommitment(params.tokenId, o))),
  };

  const witness: WitnessJson = {
    token_id: params.tokenId,
    fee: toNum(fee),
    in_value: params.inputs.map((i) => toNum(i.value)),
    in_rcm: params.inputs.map((i) => Array.from(i.rcm)),
    in_owner: params.inputs.map((i) => Array.from(i.owner)),
    in_memo_hash: params.inputs.map((i) => Array.from(memoHashOf(i))),
    out_value: params.outputs.map((o) => toNum(o.value)),
    out_rcm: params.outputs.map((o) => Array.from(o.rcm)),
    out_owner: params.outputs.map((o) => Array.from(o.owner)),
    out_memo_hash: params.outputs.map((o) => Array.from(memoHashOf(o))),
    nk: Array.from(params.nk),
    sibling: siblings.map((s) => s.sibling.map((x) => Array.from(x))),
    bit: siblings.map((s) => s.bit),
  };

  return { statement, witness };
}

/** Shield: no inputs; output 0 is the new note, output 1 is a zero-value dummy. */
export function buildShieldWitness(params: {
  tokenId: number;
  amount: bigint | number;
  note: OutputNote;
  dummy: OutputNote;
}): ProofRequest {
  if (BigInt(params.note.value) !== BigInt(params.amount)) {
    throw new Error("shield note value must equal the public amount");
  }
  const statement: StatementJson = {
    mode: MODE_SHIELD,
    token_id: params.tokenId,
    anchor: Array.from(ZERO32),
    fee: 0,
    exit_amount: toNum(params.amount),
    exit_recipient: 0,
    nullifiers: [Array.from(ZERO32), Array.from(ZERO32)],
    commitments: [
      Array.from(noteCommitment(params.tokenId, params.note)),
      Array.from(noteCommitment(params.tokenId, params.dummy)),
    ],
  };
  const witness: WitnessJson = {
    token_id: params.tokenId,
    fee: 0,
    in_value: [0, 0],
    in_rcm: [Array.from(ZERO32), Array.from(ZERO32)],
    in_owner: [Array.from(ZERO32), Array.from(ZERO32)],
    in_memo_hash: [Array.from(ZERO32), Array.from(ZERO32)],
    out_value: [toNum(params.note.value), toNum(params.dummy.value)],
    out_rcm: [Array.from(params.note.rcm), Array.from(params.dummy.rcm)],
    out_owner: [Array.from(params.note.owner), Array.from(params.dummy.owner)],
    out_memo_hash: [Array.from(memoHashOf(params.note)), Array.from(memoHashOf(params.dummy))],
    nk: Array.from(ZERO32),
    sibling: [
      Array.from({ length: DEPTH }, () => Array.from(ZERO32)),
      Array.from({ length: DEPTH }, () => Array.from(ZERO32)),
    ],
    bit: [
      new Array(DEPTH).fill(0),
      new Array(DEPTH).fill(0),
    ],
  };
  return { statement, witness };
}

/**
 * Unshield: output 0 is change, output 1 is the burn note whose value must
 * equal `exitAmount`; the node credits that amount to `exitRecipient`.
 */
export function buildUnshieldWitness(params: {
  tokenId: number;
  fee?: bigint | number;
  nk: Uint8Array;
  inputs: [PlainNote, PlainNote];
  change: OutputNote;
  exitAmount: bigint | number;
  /** Transparent recipient's u64 principal (addrToU64). May exceed 2^53. */
  exitRecipient: number | bigint;
  leaves: Uint8Array[];
  /** Owner of the burn note (not inserted); usually the spender's address. */
  burnOwner: Uint8Array;
}): ProofRequest {
  const base = buildTransferWitness({
    tokenId: params.tokenId,
    fee: params.fee ?? 0,
    nk: params.nk,
    inputs: params.inputs,
    outputs: [params.change, {
      value: params.exitAmount,
      rcm: randomBytes32(),
      owner: params.burnOwner,
      memoHash: ZERO32,
    }],
    leaves: params.leaves,
  });
  return {
    statement: {
      ...base.statement,
      mode: MODE_UNSHIELD,
      exit_amount: toNum(params.exitAmount),
      exit_recipient: params.exitRecipient,
    },
    witness: base.witness,
  };
}

// ── Note ciphertext (ML-KEM-768 envelopes) ──────────────────────────────────
//
// Plaintext layout (little-endian), mirrored by the node's structural check:
//   [0] version=1  [1..9] token  [9..17] value  [17..49] rcm
//   [49..81] owner  [81..113] memoHash  [113..115] memo_len  [..] memo
//
// The plaintext carries `memoHash` directly (rather than deriving it from the
// memo) so a wallet can recover any note whose commitment used an arbitrary
// memo hash. The recipient recomputes the commitment after opening and rejects
// an envelope that does not match its leaf.

export const NOTE_ENCODING_VERSION = 1;
export const MAX_MEMO_LEN = 128;
export const NOTE_PLAINTEXT_HEADER_LEN = 1 + 8 + 8 + 32 + 32 + 32 + 2;

export interface DecryptedNote {
  tokenId: number;
  value: bigint;
  rcm: Uint8Array;
  owner: Uint8Array;
  memoHash: Uint8Array;
  memo: Uint8Array;
}

export function encodeNotePlaintext(
  tokenId: number | bigint,
  note: { value: bigint | number; rcm: Uint8Array; owner: Uint8Array; memoHash?: Uint8Array; memo?: Uint8Array },
): Uint8Array {
  const memo = note.memo ?? new Uint8Array(0);
  if (memo.length > MAX_MEMO_LEN) throw new Error(`memo exceeds ${MAX_MEMO_LEN} bytes`);
  const out = new Uint8Array(NOTE_PLAINTEXT_HEADER_LEN + memo.length);
  const dv = new DataView(out.buffer);
  out[0] = NOTE_ENCODING_VERSION;
  dv.setBigUint64(1, BigInt(tokenId), true);
  dv.setBigUint64(9, BigInt(note.value), true);
  out.set(note.rcm, 17);
  out.set(note.owner, 49);
  out.set(memoHashOf(note), 81);
  dv.setUint16(113, memo.length, true);
  out.set(memo, 115);
  return out;
}

export function decodeNotePlaintext(bytes: Uint8Array): DecryptedNote {
  if (bytes.length < NOTE_PLAINTEXT_HEADER_LEN) throw new Error("note plaintext too short");
  if (bytes[0] !== NOTE_ENCODING_VERSION) throw new Error("unsupported note payload version");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const memoLen = dv.getUint16(113, true);
  if (memoLen > MAX_MEMO_LEN) throw new Error("memo too long");
  if (bytes.length !== NOTE_PLAINTEXT_HEADER_LEN + memoLen) throw new Error("note plaintext has trailing bytes");
  return {
    tokenId: Number(dv.getBigUint64(1, true)),
    value: BigInt(dv.getBigUint64(9, true)),
    rcm: bytes.slice(17, 49),
    owner: bytes.slice(49, 81),
    memoHash: bytes.slice(81, 113),
    memo: bytes.slice(115),
  };
}

/** Seal an output note to an ML-KEM-768 public key. */
export async function sealOutputNote(
  tokenId: number | bigint,
  note: OutputNote,
  recipientPk: Uint8Array,
): Promise<Uint8Array> {
  return wrapSecret(recipientPk, encodeNotePlaintext(tokenId, note));
}

/**
 * Open an envelope and check it against the expected leaf commitment. Throws if
 * the key is wrong, the envelope is malformed/tampered, or the decrypted note
 * does not hash to `expectedCommitment`.
 */
export async function openOutputNote(
  envelope: Uint8Array,
  recipientSk: Uint8Array,
  expectedCommitment: Uint8Array,
): Promise<DecryptedNote> {
  const plaintext = await unwrapSecret(recipientSk, envelope);
  const note = decodeNotePlaintext(plaintext);
  const cm = hashNote(note.tokenId, note.value, note.rcm, note.owner, note.memoHash);
  if (bytesToHex(cm) !== bytesToHex(expectedCommitment)) {
    throw new Error("envelope does not match the commitment");
  }
  return note;
}

// ── Sync + prove ─────────────────────────────────────────────────────────────

export interface PoolLeaf {
  index: number;
  commitment: string;
}

/**
 * JSON for the prover, exact for u64 fields.
 *
 * `exit_recipient` is a u64 principal (often > 2^53), which `JSON.stringify`
 * would round and the prover would then commit a different statement than the
 * node verifies. Bigints are emitted as bare JSON integer literals.
 */
function stringifyProofRequest(request: ProofRequest): string {
  const TOKEN = "__spc_bigint__";
  const text = JSON.stringify(request, (_k, v) =>
    typeof v === "bigint" ? `${TOKEN}${v.toString()}` : v,
  );
  return text.replace(new RegExp(`"${TOKEN}(-?[0-9]+)"`, "g"), "$1");
}

export class ConfidentialWallet {
  constructor(
    private readonly client: SierpinskiClient,
    private readonly options: { proverUrl?: string } = {},
  ) {}

  /** Fetch every published commitment for a token (paged). */
  async syncLeaves(token: string): Promise<PoolLeaf[]> {
    const all: PoolLeaf[] = [];
    let from = 0;
    for (;;) {
      const page = await this.client.getPoolLeaves(token, from, 512);
      all.push(...page.leaves);
      if (all.length >= page.count || page.leaves.length === 0) break;
      from = page.from + page.leaves.length;
    }
    return all;
  }

  /** Leaves as raw bytes, in index order, for `buildTree`. */
  async syncLeafBytes(token: string): Promise<Uint8Array[]> {
    const leaves = await this.syncLeaves(token);
    const out: Uint8Array[] = [];
    for (const leaf of leaves) out[leaf.index] = hexToBytes(leaf.commitment);
    return out;
  }

  /**
   * Fetch leaves, fetch the ciphertexts for them, and return the notes this
   * wallet can open. Envelopes that do not decrypt or do not match the leaf
   * commitment are skipped, so one bad envelope cannot hide the others.
   */
  async syncNotes(token: string, recipientSk: Uint8Array): Promise<PlainNote[]> {
    const leaves = await this.syncLeaves(token);
    const found: PlainNote[] = [];
    const pageSize = 16;
    for (let i = 0; i < leaves.length; i += pageSize) {
      const batch = leaves.slice(i, i + pageSize);
      const page = await this.client.getNoteCiphertexts(batch.map((leaf) => leaf.commitment));
      const byCommitment = new Map(page.notes.map((n) => [n.commitment, n.envelopes]));
      if (page.truncated) {
        // The node stopped early to keep the response bounded; fetch the rest
        // one at a time rather than losing those notes.
        for (const leaf of batch) {
          if (byCommitment.has(leaf.commitment)) continue;
          const single = await this.client.getNoteCiphertext(leaf.commitment);
          byCommitment.set(single.commitment, single.envelopes);
        }
      }
      for (const leaf of batch) {
        const envelopes = byCommitment.get(leaf.commitment) ?? [];
        const expected = hexToBytes(leaf.commitment);
        for (const envHex of envelopes) {
          try {
            const note = await openOutputNote(hexToBytes(envHex), recipientSk, expected);
            found.push({
              index: leaf.index,
              value: note.value,
              rcm: note.rcm,
              owner: note.owner,
              memoHash: note.memoHash,
              memo: note.memo,
            });
            break;
          } catch {
            // Wrong recipient or a forged/tampered envelope; try the next one.
          }
        }
      }
    }
    return found;
  }

  /**
   * Seal each non-zero output to the recipient (and the auditor, for a regulated
   * token) and publish the ciphertexts under the output commitments. Delivery
   * is independent of the proof: call this after the op is accepted.
   */
  async publishNotes(
    token: string,
    tokenId: number | bigint,
    outputs: OutputNote[],
    keys: { recipientPk: Uint8Array; auditorPk?: Uint8Array },
  ): Promise<void> {
    for (const output of outputs) {
      if (BigInt(output.value) === 0n) continue;
      const commitment = bytesToHex(noteCommitment(tokenId, output));
      const envelopes = [bytesToHex(await sealOutputNote(tokenId, output, keys.recipientPk))];
      if (keys.auditorPk) {
        envelopes.push(bytesToHex(await sealOutputNote(tokenId, output, keys.auditorPk)));
      }
      await this.client.submitNotes({ token, commitment, envelopes });
    }
  }

  /** POST a witness to a local/delegated prover and return the hex receipt. */
  async prove(request: ProofRequest): Promise<string> {
    const url = this.options.proverUrl;
    if (!url) throw new Error("no prover configured (set proverUrl)");
    const res = await fetch(`${url.replace(/\/$/, "")}/v1/prove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stringifyProofRequest(request),
    });
    const body = (await res.json()) as { proof?: string; error?: string };
    if (!res.ok || !body.proof) {
      throw new Error(body.error ?? `prover HTTP ${res.status}`);
    }
    return body.proof;
  }

  /** Build and prove a transfer in one call. */
  async transfer(params: Parameters<typeof buildTransferWitness>[0]): Promise<{
    request: ProofRequest;
    proof: string;
  }> {
    const request = buildTransferWitness(params);
    return { request, proof: await this.prove(request) };
  }
}
