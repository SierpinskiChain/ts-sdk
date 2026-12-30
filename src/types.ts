/**
 * Shared types for the Sierpinski RPC protocol.
 * Mirrors the JSON-RPC interface exposed by the Zig node.
 */

// ── JSON-RPC wire types ───────────────────────────────────────────────────────

export interface RpcRequest {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
  id: number;
}

export interface RpcResponse<T = unknown> {
  jsonrpc: "2.0";
  result?: T;
  error?: RpcError;
  id: number;
}

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

/** One request inside a `client.rpcBatch(...)` call. */
export interface RpcBatchRequest {
  method: string;
  params?: unknown;
}

/**
 * One entry of a `client.rpcBatch(...)` result, aligned to the request order.
 * Discriminate on `"result" in item` / `"error" in item` (or `item.error`).
 */
export type RpcBatchResult<T = unknown> =
  | { result: T; error?: undefined }
  | { result?: undefined; error: RpcError };

// ── Domain types ─────────────────────────────────────────────────────────────

export interface NodeInfo {
  nodeId: string;
  version: string;
  chainId: string;
  blockHeight: number;
  peers: number;
  synced: boolean;
}

/** One row of `getPeers` — the node's live peer table. */
export interface PeerInfo {
  /** Peer node id (0..255). */
  id: number;
  /** Configured host of the peer (empty if unknown). */
  host: string;
  /** P2P port the peer listens on. */
  port: number;
  /** `"connected"` while the outbound link is up, else `"disconnected"`. */
  status: "connected" | "disconnected";
  /** The node's own socket to the peer is up. */
  connected: boolean;
  /**
   * The peer is alive: connected, or an active roster member participating in
   * the committed consensus. A root node holds no socket to the leaf set, so
   * `connected` alone marked healthy leaf nodes offline. Absent on older nodes
   * — fall back to `connected`.
   */
  healthy?: boolean;
  /** Member of the active roster (seat holder/owner, or a staked leaf set). */
  active?: boolean;
  /** Last advertised next-height tip from the peer (0 = none yet). */
  tip: number;
}

export interface Block {
  height: number;
  hash: string;
  parentHash: string;
  timestamp: number;
  transactions: string[];
  validator: string;
}

export interface Transaction {
  hash: string;
  from: string;
  to: string;
  /** Amount in micro-SPC */
  amount: bigint;
  nonce: bigint;
  signature: string;
  pubkey: string;
  blockHeight?: number;
  status: "pending" | "confirmed" | "failed";
}

export interface BalanceResult {
  address: string;
  /** Balance in micro-SPC */
  balance: bigint;
}

export interface SendTxResult {
  txHash: string;
  status: "accepted" | "rejected";
  reason?: string;
}

export interface SignedTx {
  from: string;
  to: string;
  amount: bigint;
  nonce: bigint;
  signature: string;
  pubkey: string;
}

// ── Client config ─────────────────────────────────────────────────────────────

export interface SierpinskiClientConfig {
  /**
   * Node RPC base URL (no `/rpc` suffix — the client appends it), e.g.
   * "https://rpc.testnet.sierpinskichain.com" or "http://localhost:40410".
   * A trailing `/rpc` is stripped for backwards compatibility.
   */
  nodeUrl: string;
  /** Optional fallback RPC URLs tried after primary for retryable failures */
  fallbackNodeUrls?: string[];
  /** Optional bearer token for authenticated nodes */
  authToken?: string;
  /** Timeout in ms for HTTP requests (default: 10_000) */
  timeoutMs?: number;
  /** Max retry rounds for retryable network/http failures (default: 1) */
  maxRetries?: number;
  /** Delay between retry rounds in ms (default: 0) */
  retryDelayMs?: number;
  /** Optional idempotency key prefix for RPC headers */
  idempotencyKeyPrefix?: string;
  /** Allow retries/failover for mutating methods (default: false) */
  retryUnsafeMethods?: boolean;
  /** WebSocket URL override (default: derived from nodeUrl) */
  wsUrl?: string;
  /** Auto-reconnect interval in ms (default: 3_000) */
  reconnectIntervalMs?: number;
}

// ── WebSocket subscription types ──────────────────────────────────────────────

export type SubscriptionTopic =
  | "blocks"
  | "transactions"
  | "peers"
  | "contract_events"
  | "escrow_events";

export interface BlockEvent {
  type: "block";
  data: Block;
}

export interface TxEvent {
  type: "transaction";
  data: Transaction;
}

export type NodeEvent = BlockEvent | TxEvent;

export type EventHandler<T> = (event: T) => void;
export type UnsubscribeFn = () => void;

// ── Escrow types ────────────────────────────────────────────────────────────

export type EscrowMode = "2of2" | "2of3";
export type EscrowStatus =
  | "created"
  | "funded"
  | "released"
  | "refunded"
  | "disputed"
  | "resolved";
export type EscrowOutcome = "release" | "refund";

export interface CreateEscrowParams {
  escrow_id?: bigint;
  mode: EscrowMode;
  buyer: string | bigint;
  seller: string | bigint;
  arbiter?: string | bigint;
  amount: bigint;
  auto_refund_at?: bigint;
}

export interface EscrowActionParams {
  escrow_id: bigint;
  actor?: string | bigint;
}

export interface ResolveDisputeParams extends EscrowActionParams {
  actor: string | bigint;
  outcome: EscrowOutcome;
}

export interface GetEscrowParams {
  escrow_id: bigint;
  now?: bigint;
}

export interface EscrowRecord {
  accepted: boolean;
  escrow_id: bigint;
  mode: EscrowMode;
  status: EscrowStatus;
  buyer: bigint;
  seller: bigint;
  arbiter: bigint;
  amount: bigint;
  created_at: bigint;
  auto_refund_at: bigint;
  funded_at: bigint;
  closed_at: bigint;
  settlement: "none" | EscrowOutcome;
}

export interface EscrowMutationResult {
  accepted: boolean;
  escrow_id: bigint;
  status: EscrowStatus;
  settled?: boolean;
  outcome?: EscrowOutcome;
}

export interface EscrowEvent {
  action: string;
  escrow_id: bigint;
  status: EscrowStatus;
  buyer: bigint;
  seller: bigint;
  amount: bigint;
  timestamp: bigint;
  raw: unknown;
}

export interface EscrowEventFilter {
  action?: string;
  escrowId?: bigint;
  status?: EscrowStatus;
}

// ── Multi-Sig ────────────────────────────────────────────────────────────────

export type ProposalType =
  | "transfer"
  | "mint"
  | "burn"
  | "freeze"
  | "unfreeze"
  | "add_signer"
  | "remove_signer"
  | "change_threshold";

export type ProposalStatus = "pending" | "executed" | "cancelled" | "expired";

export interface MultisigSigner {
  index: number;
  address: string; // .sp address
}

export interface MultisigAccount {
  id: number;
  signers: MultisigSigner[];
  signer_addresses: string[];
  signer_count: number;
  threshold: number;
  nonce: number;
  /** The vault's own on-chain `.sp` address (derived from id + chain id).
   *  A multisig can hold funds here; users import by this address. */
  address?: string;
}

export interface MultisigPendingTx {
  id: number;
  account_id: number;
  proposal_type: ProposalType;
  data: string; // base64 encoded
  approvals: number[]; // signer indices that approved
  proposer_index: number;
  created_at: number; // unix timestamp
  expires_at: number;
  status: ProposalStatus;
}

export interface CreateMultisigParams {
  signers: string[]; // .sp addresses
  threshold: number;
}

export interface CreateMultisigResult {
  accepted: boolean;
  account_id: number;
}

export interface ProposeMultisigTxParams {
  account_id: number;
  proposal_type: ProposalType;
  data_b64: string; // base64 encoded payload
}

export interface ProposeMultisigTxResult {
  accepted: boolean;
  tx_id: number;
}

export interface ApproveMultisigTxParams {
  account_id: number;
  tx_id: number;
}

export interface ApproveMultisigTxResult {
  accepted: boolean;
  threshold_met: boolean;
}

export interface ExecuteMultisigTxParams {
  account_id: number;
  tx_id: number;
}

export interface ExecuteMultisigTxResult {
  accepted: boolean;
  account_id: number;
  tx_id: number;
}

export interface GetMultisigPendingTxsParams {
  account_id: number;
}

export interface CancelMultisigTxParams {
  account_id: number;
  tx_id: number;
}

export interface RevokeMultisigApprovalParams {
  account_id: number;
  tx_id: number;
}

export interface MultisigActionResult {
  accepted: boolean;
  account_id: number;
  tx_id: number;
}
