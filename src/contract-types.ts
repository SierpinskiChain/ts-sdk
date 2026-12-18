import type { SierpinskiClientConfig } from "./types.js";

export interface ContractClientConfig extends SierpinskiClientConfig {
  /** WebSocket topic used for contract events. */
  contractEventTopic?: string;
}

/** Bytecode accepted by `deployWasm`: raw bytes, an ArrayBuffer, base64, or `0x`-hex. */
export type ContractWasmInput = Uint8Array | ArrayBuffer | string;

/** Caller-auth fields the node verifies for a signed `callContract`. */
export interface ContractCallAuth {
  caller_pubkey: string;
  caller_signature: string;
  caller_ts_ms: number;
  caller_nonce: number;
  caller_alg?: number;
  caller_sig_version?: number;
}

export interface WasmDeployParams {
  /** Contract name. The node salts the address with it. */
  contract: string;
  /** Optional display name; defaults to `contract`. */
  name?: string;
  wasm: ContractWasmInput;
  /** Caller `.sp` address (used for deployer attribution and signing). */
  caller?: string;
  /** Deployer public key; the node derives the contract address from it. */
  pubkey?: string;
  /** Signed-deploy auth for self-custody sessions. */
  auth?: ContractCallAuth;
  /** Optional initial KV entry. */
  init?: { key: string; value: string };
  symbol?: string;
  decimals?: number;
  maxSupply?: number | string | bigint;
  kind?: string;
  /** Verify `getContract().bytecode_hash` after deploy. Default `true`. */
  verify?: boolean;
  verifyTimeoutMs?: number;
  verifyIntervalMs?: number;
}

export interface WasmDeployResult {
  accepted: boolean;
  name?: string;
  contract_address: string;
  tx_hash?: string;
  deployer?: string;
  keys?: number;
  /** BLAKE3 hash of the bytecode sent to the node. */
  code_hash: string;
}

export interface ContractCallParams {
  contract: string;
  method: string;
  /** Pipe-delimited or contract-defined argument string. Defaults to "". */
  args?: string;
  caller: string;
  /** Signed-caller fields for production nodes with `require_signed_callers`. */
  auth?: ContractCallAuth;
}

export interface ContractCallResult {
  accepted: boolean;
  contract_address: string;
  method: string;
  tx_hash?: string;
  result?: string;
  code?: number;
  error?: string;
}

export interface ContractQueryParams {
  contract: string;
  key: string;
}

export interface ContractQueryResult {
  accepted: boolean;
  contract_address: string;
  /** Convenience alias for `contract_address`. */
  contract: string;
  key: string;
  found: boolean;
  value?: string;
}

export interface ContractInfo {
  found: boolean;
  address: string;
  name?: string | null;
  owner?: string | null;
  kind?: string | null;
  bytecode_hash?: string | null;
  created_at?: number;
  tx_hash?: string | null;
  token_id?: string | null;
}

// ── Legacy KV-only contract calls (kept for compatibility) ────────────────────

export interface DeployParams {
  contract: string;
  key?: string;
  value?: string;
}

export interface DeployResult {
  accepted: boolean;
  /** Convenience alias for `contract_address`. */
  contract: string;
  contract_address?: string;
  keys: number;
}

export interface CallParams {
  contract: string;
  key: string;
  value: string;
}

export interface CallResult {
  accepted: boolean;
  /** Convenience alias for `contract_address`. */
  contract?: string;
  contract_address?: string;
  key?: string;
  method?: string;
  tx_hash?: string;
  result?: string;
  code?: number;
  error?: string;
}

export interface QueryParams {
  contract: string;
  key: string;
}

export interface QueryResult {
  accepted: boolean;
  /** Convenience alias for `contract_address`. */
  contract: string;
  contract_address?: string;
  key: string;
  found: boolean;
  value?: string;
}

export interface ContractEvent {
  event: string;
  contract?: string;
  key?: string;
  value?: string;
  data: Record<string, unknown>;
  raw: unknown;
}

export interface ContractEventFilter {
  event?: string;
  contract?: string;
  key?: string;
}

export type ContractEventHandler = (event: ContractEvent) => void;
export type UnsubscribeFn = () => void;

export type WasmExportKind = "function" | "table" | "memory" | "global";
export type AbiMode = "query" | "call";

export interface WasmExportEntry {
  name: string;
  kind: WasmExportKind;
}

export interface AbiMethod {
  name: string;
  mode: AbiMode;
  /** KV key for a `query` method. Defaults to the name with a query prefix stripped. */
  key?: string;
  /** Documentation hint for the pipe-delimited argument string. */
  args?: string;
  /** Documentation hint for the return value. */
  returns?: string;
  description?: string;
}

export interface ContractAbi {
  name?: string;
  version?: string;
  description?: string;
  /** BLAKE3 hash of the bytecode this ABI describes, when known. */
  codeHash?: string;
  methods: AbiMethod[];
}

export interface BindingGenerationOptions {
  contract: string;
  clientVarName?: string;
}
