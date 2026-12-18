/**
 * Confidential-pool types for the Sierpinski SDK.
 *
 * The chain never sees note values: a client proves the statement off-chain
 * (RISC Zero) and submits the op with the proof bytes. The RPC handler stores
 * the proof under its content address and queues the op; validators verify it
 * at block apply.
 */

export interface ConfidentialPoolInfo {
  enabled: boolean;
  /** Hex-encoded note-tree root (absent before the first shield). */
  root?: string;
  /** Transparent value held by the pool, in base units. */
  escrow: number;
  /** Fees accrued inside the pool. */
  fees: number;
  /** Number of note commitments in the tree. */
  notes: number;
  /** Recent roots that remain spendable. */
  anchors?: number;
}

export interface EnableConfidentialParams {
  /** Token id or symbol. */
  token: string;
  /** Issuer `.sp` address; the chain checks it against the token issuer. */
  from: string;
  enable?: boolean;
}

export interface ShieldParams {
  token: string;
  from: string;
  /** Public deposit amount, in base units. */
  amount: bigint | number;
  /** Commitment of the new note (32-byte hex). */
  commitment: string;
  /** Commitment of the zero-value dummy output required by the fixed shape. */
  dummyCommitment: string;
  /** Hex-encoded RISC Zero receipt. */
  proof: string;
}

export interface ConfidentialTransferParams {
  token: string;
  from: string;
  fee?: bigint | number;
  /** Current note-tree root the inputs are proven against (32-byte hex). */
  anchor: string;
  /** Two nullifiers (32-byte hex each). */
  nullifiers: [string, string];
  /** Two output commitments (32-byte hex each). */
  commitments: [string, string];
  /** Hex-encoded RISC Zero receipt. */
  proof: string;
}

export interface UnshieldParams extends ConfidentialTransferParams {
  /** Amount leaving the pool, in base units; bound to output 1. */
  exitAmount: bigint | number;
  /** Transparent recipient `.sp` address. */
  to: string;
}

export interface ConfidentialOpResult {
  status: string;
  /** Content address of the proof, for lookup. */
  proof_digest?: string;
}

export interface ProofUploadResult {
  proof_digest: string;
  bytes: number;
}

export interface NullifierStatus {
  spent: boolean;
}
