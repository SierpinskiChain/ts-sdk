/**
 * MPC types and typed errors — mirrors `services/mpc/proto/errors.ts`.
 *
 * The coordinator returns a **stable code** on every failure, so wallets and
 * banking apps branch on `MpcError.code` instead of matching strings. Keeping
 * this list byte-identical to the service is what makes the SDK's error
 * handling meaningful: an unknown code from a newer coordinator is treated as
 * `INTERNAL` rather than guessed at.
 *
 * Design: MPC.md §7.3 and §9.
 */

// ── Errors ───────────────────────────────────────────────────────────────────

export const MPC_ERROR_CODES = [
  // Envelope / binding
  "INVALID_ENVELOPE",
  "INVALID_THRESHOLD",
  "REQUEST_EXPIRED",
  "REQUEST_REPLAY",
  "REQUEST_IN_FLIGHT",
  "BINDING_MISMATCH",
  // Policy
  "POLICY_DENIED",
  "POLICY_NOT_FOUND",
  "AMOUNT_EXCEEDS_LIMIT",
  "DAILY_LIMIT_EXCEEDED",
  "DESTINATION_NOT_ALLOWED",
  "UNAUTHORIZED",
  // Sessions
  "SESSION_NOT_FOUND",
  "SESSION_EXPIRED",
  "SESSION_CONSUMED",
  "SESSION_NOT_APPROVED",
  "ALREADY_APPROVED",
  "INSUFFICIENT_SIGNERS",
  // Recovery
  "RECOVERY_NOT_FOUND",
  "RECOVERY_NOT_ELIGIBLE",
  "RECOVERY_COOLING",
  "RECOVERY_ALREADY_APPROVED",
  "RECOVERY_COMPLETED",
  // Rounds
  "ROUND_TIMEOUT",
  "ROUND_ABORTED",
  "SIGNER_REJECTED",
  "BAD_COMMITMENT",
  "BAD_PARTIAL",
  "AGGREGATION_FAILED",
  "SIGNATURE_INVALID",
  // Infrastructure
  "BACKEND_UNAVAILABLE",
  "UPSTREAM_UNAVAILABLE",
  "RATE_LIMITED",
  "INTERNAL",
] as const;

export type MpcErrorCode = (typeof MPC_ERROR_CODES)[number];

const ERROR_SET: ReadonlySet<string> = new Set(MPC_ERROR_CODES);

/** HTTP status the coordinator uses for each code (client-side mirror). */
export const MPC_ERROR_STATUS: Record<MpcErrorCode, number> = {
  INVALID_ENVELOPE: 400,
  INVALID_THRESHOLD: 400,
  REQUEST_EXPIRED: 410,
  REQUEST_REPLAY: 409,
  REQUEST_IN_FLIGHT: 409,
  BINDING_MISMATCH: 400,
  POLICY_DENIED: 403,
  POLICY_NOT_FOUND: 403,
  AMOUNT_EXCEEDS_LIMIT: 403,
  DAILY_LIMIT_EXCEEDED: 403,
  DESTINATION_NOT_ALLOWED: 403,
  UNAUTHORIZED: 401,
  SESSION_NOT_FOUND: 404,
  SESSION_EXPIRED: 410,
  SESSION_CONSUMED: 409,
  SESSION_NOT_APPROVED: 403,
  ALREADY_APPROVED: 409,
  INSUFFICIENT_SIGNERS: 409,
  RECOVERY_NOT_FOUND: 404,
  RECOVERY_NOT_ELIGIBLE: 403,
  RECOVERY_COOLING: 403,
  RECOVERY_ALREADY_APPROVED: 409,
  RECOVERY_COMPLETED: 410,
  ROUND_TIMEOUT: 504,
  ROUND_ABORTED: 409,
  SIGNER_REJECTED: 403,
  BAD_COMMITMENT: 400,
  BAD_PARTIAL: 400,
  AGGREGATION_FAILED: 500,
  SIGNATURE_INVALID: 500,
  BACKEND_UNAVAILABLE: 503,
  UPSTREAM_UNAVAILABLE: 503,
  RATE_LIMITED: 429,
  INTERNAL: 500,
};

export class MpcError extends Error {
  readonly code: MpcErrorCode;
  readonly detail?: string;

  constructor(code: MpcErrorCode, message: string, detail?: string) {
    super(message);
    this.name = "MpcError";
    this.code = code;
    this.detail = detail;
  }

  get status(): number {
    return MPC_ERROR_STATUS[this.code] ?? 500;
  }

  toJSON(): { code: MpcErrorCode; message: string; detail?: string } {
    return this.detail === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, detail: this.detail };
  }
}

export function isMpcError(value: unknown): value is MpcError {
  return value instanceof MpcError;
}

/** Normalise an unknown thrown value into an `MpcError` (never leaks a raw Error). */
export function asMpcError(value: unknown): MpcError {
  if (value instanceof MpcError) return value;
  if (value instanceof Error) return new MpcError("INTERNAL", value.message);
  return new MpcError("INTERNAL", String(value));
}

/** Fail closed with a typed code. */
export function mpcFail(code: MpcErrorCode, message: string, detail?: string): never {
  throw new MpcError(code, message, detail);
}

/** Coerce an arbitrary server code into the known vocabulary. */
export function normalizeMpcErrorCode(raw: unknown): MpcErrorCode {
  return typeof raw === "string" && ERROR_SET.has(raw) ? (raw as MpcErrorCode) : "INTERNAL";
}

// ── Domain types (mirror `services/mpc/proto/envelope.ts`) ───────────────────

export const MPC_SIGN_KINDS = [
  "transfer",
  "token_transfer",
  "contract_call",
  "treasury_exec",
] as const;
export type SignKind = (typeof MPC_SIGN_KINDS)[number];

export const MPC_STEP_UP_MODES = ["none", "biometric", "quorum"] as const;
export type StepUpMode = (typeof MPC_STEP_UP_MODES)[number];

export const MAX_SIGNERS = 32;

export interface TransferPayload {
  chain_id: string;
  from: string;
  to: string;
  amount: string;
  nonce: string;
}

export interface TokenTransferPayload {
  chain_id: string;
  from: string;
  token_symbol: string;
  to: string;
  amount: string;
  nonce: string;
}

export interface ContractCallPayload {
  chain_id: string;
  contract_sp: string;
  method: string;
  args: string;
  principal: string;
  timestamp_ms: string;
  nonce: string;
}

export interface TreasuryExecPayload {
  chain_id: string;
  account_id: string;
  tx_id: string;
  proposal_type: number;
  data?: string;
}

export type SignPayload =
  | TransferPayload
  | TokenTransferPayload
  | ContractCallPayload
  | TreasuryExecPayload;

export interface SignBinding {
  /** `blake3(preimage)` — the coordinator recomputes and never trusts it. */
  tx_hash: string;
  nonce: string;
  expires_at_ms: number;
}

export interface SessionClaim {
  session_token: string;
  auto_approve: boolean;
  step_up: StepUpMode;
  device_attestation: string;
}

export interface RequestThreshold {
  t: number;
  n: number;
}

export interface SignRequestEnvelope {
  request_id: string;
  account: string;
  kind: SignKind;
  binding: SignBinding;
  purpose: string;
  dapp_origin: string;
  policy_id: string;
  payload: SignPayload;
  session?: SessionClaim;
  threshold?: RequestThreshold;
  rounds?: { signers: string[] };
}

export interface SignResult {
  request_id: string;
  account: string;
  tx_hash: string;
  /** 64-byte Ed25519 aggregate, base64. */
  signature: string;
  session_id: string;
  auto_approved: boolean;
  requested_at_ms: number;
  completed_at_ms: number;
}

// ── Account / session ────────────────────────────────────────────────────────

/** How a wallet account is controlled. */
export type AccountKind = "local" | "threshold_key";

export interface MpcAccount {
  /** `.sp` address derived from the group public key. */
  account: string;
  /** 32-byte FROST group public key, lowercase hex. */
  groupPubkeyHex: string;
  /** On-chain policy this account signs under (`group:<id>` or an alias). */
  policyId: string;
  /** Default confirmation mode shown in the UI. */
  stepUp: StepUpMode;
  accountKind: "threshold_key";
}

export interface MpcSession {
  /** Opaque bearer token handed to the coordinator. Never persisted. */
  token: string;
  expiresAtMs: number;
  autoApprove: boolean;
  stepUp: StepUpMode;
  deviceAttestation: string;
}
