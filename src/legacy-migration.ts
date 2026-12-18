/**
 * v1 → v2 account migration planner and journal.
 *
 * Scope: only state that *can* be moved by a signed transaction is planned.
 *
 * | State | Movable by this tool | How |
 * |---|---|---|
 * | Native SPC (available) | yes | signed `sendTransaction` self-transfer |
 * | SRC-20 token balances (`bal:<addr>` keys) | yes | signed `callContract` `transfer` |
 * | Native SPC locked as stake (`Account.staked`) | no | unstake first (operator step) |
 * | Operator stake registry (`stake.zig`, keyed by u64) | no | re-stake from the v2 key |
 * | Contract roles / allowances | no | re-grant against the v2 address |
 * | KYC SBTs | no | issuer re-issues |
 *
 * The non-movable rows need a node-side state rekey (a consensus upgrade). See
 * `docs/legacy-migration.md` §4 for the design; this module deliberately does
 * not pretend to move them.
 */
import { transferPreimage } from "./domain.js";

export const V1_ADDRESS_LEN = 15;
export const V2_FULL_LEN = 25;
/** `state_machine.TRANSFER_FEE_BP`: 0.1% charged on top of the amount. */
export const DEFAULT_FEE_BP = 10;

export interface TokenHolding {
  /** Contract `.sp` address (v1-width, e.g. `5XfdVY7rNu7a.sp`). */
  contract: string;
  symbol: string;
  /** Raw balance in the token's smallest unit (decimal string). */
  raw: string;
}

export interface MigrationInput {
  v1: string;
  v2: string;
  /** Spendable native balance in μSPC (decimal string). */
  nativeAvailable: string;
  /** Native balance locked as stake in μSPC (reported, not moved). */
  nativeStaked?: string;
  tokens?: TokenHolding[];
  /** Fee in basis points; pass 0 on a zero-fee chain. */
  feeBp?: number;
}

export type StepKind = "native" | "token";

export interface MigrationStep {
  kind: StepKind;
  /** Human-readable label for logs. */
  label: string;
  contract?: string;
  symbol?: string;
  /** Raw amount to move (μSPC for native, token units for tokens). */
  amount: string;
}

export interface MigrationPlan {
  v1: string;
  v2: string;
  feeBp: number;
  steps: MigrationStep[];
  /** Reasons a move cannot be planned at all (never silently dropped). */
  blocked: string[];
  /** State that this tool cannot move; surfaced for the operator. */
  warnings: string[];
}

/** Largest amount that leaves `amount + fee <= raw` with `fee = floor(amount * bp / 10000)`. */
export function amountAfterFee(raw: bigint, feeBp: number = DEFAULT_FEE_BP): bigint {
  if (raw <= 0n) return 0n;
  if (feeBp <= 0) return raw;
  const bp = BigInt(feeBp);
  let amount = (raw * 10_000n) / (10_000n + bp);
  // The closed form ignores fee rounding (floor), so the true maximum can be a
  // few units higher. Nudge up while the next unit is still affordable. The
  // bound guarantees termination even for absurd fee rates.
  for (let i = 0; i < 32; i++) {
    const next = amount + 1n;
    if (next + (next * bp) / 10_000n > raw) break;
    amount = next;
  }
  return amount;
}

/** `transferFee` exactly as the state machine computes it. */
export function transferFee(amount: bigint, feeBp: number = DEFAULT_FEE_BP): bigint {
  if (feeBp <= 0) return 0n;
  return (amount * BigInt(feeBp)) / 10_000n;
}

function isRawInteger(s: string): boolean {
  return /^[0-9]+$/.test(s) && s.length > 0;
}

function isV1Address(a: string): boolean {
  return a.length === V1_ADDRESS_LEN && a.endsWith(".sp");
}

function isV2Address(a: string): boolean {
  return a.length === V2_FULL_LEN && a.endsWith(".sp");
}

/**
 * Build an ordered plan. Pure: no I/O, so it is safe to run offline and to
 * snapshot in tests.
 */
export function planMigration(input: MigrationInput): MigrationPlan {
  const feeBp = input.feeBp ?? DEFAULT_FEE_BP;
  const plan: MigrationPlan = {
    v1: input.v1,
    v2: input.v2,
    feeBp,
    steps: [],
    blocked: [],
    warnings: [],
  };

  if (!isV1Address(input.v1)) {
    plan.blocked.push(`source ${input.v1 || "<empty>"} is not a v1 address (${V1_ADDRESS_LEN} chars + .sp)`);
  }
  if (!isV2Address(input.v2)) {
    plan.blocked.push(`target ${input.v2 || "<empty>"} is not a v2 address (${V2_FULL_LEN} chars + .sp)`);
  }
  if (plan.blocked.length > 0) return plan;

  if (!isRawInteger(input.nativeAvailable)) {
    plan.blocked.push(`nativeAvailable is not an integer amount: ${input.nativeAvailable}`);
  } else {
    const available = BigInt(input.nativeAvailable);
    const amount = amountAfterFee(available, feeBp);
    if (available <= 0n) {
      plan.warnings.push("no spendable native balance");
    } else if (amount <= 0n) {
      plan.blocked.push(`available balance ${available} is smaller than the transfer fee`);
    } else {
      plan.steps.push({
        kind: "native",
        label: `native SPC ${amount}μ (fee ${transferFee(amount, feeBp)}μ)`,
        amount: amount.toString(),
      });
    }
  }

  const staked = input.nativeStaked ?? "0";
  if (isRawInteger(staked) && BigInt(staked) > 0n) {
    plan.warnings.push(
      `${staked}μ is locked as stake; unstake first, then re-stake from the v2 address`,
    );
  }

  for (const t of input.tokens ?? []) {
    if (!isRawInteger(t.raw)) {
      plan.warnings.push(`${t.symbol || t.contract}: balance is not an integer (${t.raw})`);
      continue;
    }
    if (BigInt(t.raw) <= 0n) continue;
    plan.steps.push({
      kind: "token",
      label: `${t.symbol || t.contract} ${t.raw}`,
      contract: t.contract,
      symbol: t.symbol,
      amount: t.raw,
    });
  }

  if (plan.steps.some(s => s.kind === "token")) {
    plan.warnings.push(
      "token moves are signed contract calls: each contract must expose the SRC-20 `transfer` method",
    );
  }
  plan.warnings.push(
    "contract roles, allowances and KYC SBTs are keyed by address and are NOT moved",
  );

  return plan;
}

/** Args string the SRC-20 `transfer` entrypoint parses: `"{to}|{raw}"`. */
export function tokenTransferArgs(v2: string, raw: string): string {
  return `${v2}|${raw}`;
}

/**
 * Message verified by `RpcServer.verifyContractCallerAuth`:
 * the raw UTF-8 string
 * `"spc-contract-call-v1|{chain_id}|{contract}|{method}|{args}|{ts_ms}|{nonce}"`.
 * Note: no hash — sign these exact bytes.
 */
export function contractCallMessage(
  contract: string,
  method: string,
  args: string,
  timestampMs: number,
  nonce: number,
  chainId: number | bigint,
): Uint8Array {
  return new TextEncoder().encode(
    `spc-contract-call-v1|${chainId}|${contract}|${method}|${args}|${timestampMs}|${nonce}`,
  );
}

/** Chain-id bound preimage for the native self-transfer (v2 signature domain). */
export function nativeMigrationPreimage(
  chainId: bigint,
  v1: string,
  v2: string,
  amount: bigint,
  nonce: bigint,
): Uint8Array {
  return transferPreimage(chainId, v1, v2, amount, nonce);
}

// ── Journal ───────────────────────────────────────────────────────────────────

export type StepStatus = "pending" | "done" | "skipped" | "failed";

export interface JournalStep {
  kind: StepKind;
  contract?: string;
  symbol?: string;
  amount: string;
  status: StepStatus;
  /** Transaction hash / contract-call hash once done. */
  hash?: string;
  error?: string;
  /** ISO timestamp of the last state change. */
  at?: string;
}

export interface MigrationJournal {
  version: 1;
  v1: string;
  v2: string;
  chainId: string;
  startedAt: string;
  updatedAt: string;
  steps: JournalStep[];
}

/** Stable identity of a step across re-plans (amounts may change on re-deposit). */
export function stepKey(step: { kind: StepKind; contract?: string }): string {
  return step.kind === "token" ? `token:${step.contract}` : "native";
}

export function newJournal(
  plan: MigrationPlan,
  chainId: bigint | string | number,
  now: Date = new Date(),
): MigrationJournal {
  const ts = now.toISOString();
  return {
    version: 1,
    v1: plan.v1,
    v2: plan.v2,
    chainId: String(chainId),
    startedAt: ts,
    updatedAt: ts,
    steps: plan.steps.map(s => ({
      kind: s.kind,
      contract: s.contract,
      symbol: s.symbol,
      amount: s.amount,
      status: "pending" as const,
    })),
  };
}

/**
 * Merge a fresh plan into an existing journal.
 *
 * - Refuses to reuse a journal for a different source or target address.
 * - A step already `done` with the same amount keeps its hash (idempotent
 *   resume). If the on-chain amount changed (new deposits), the step resets to
 *   `pending` with the new amount so the difference is moved.
 * - Steps that no longer appear in the plan are marked `skipped`.
 */
export function resumeJournal(
  existing: MigrationJournal,
  plan: MigrationPlan,
  now: Date = new Date(),
): MigrationJournal {
  if (existing.v1 !== plan.v1 || existing.v2 !== plan.v2) {
    throw new Error(
      `journal is for ${existing.v1} → ${existing.v2}, not ${plan.v1} → ${plan.v2}`,
    );
  }
  const ts = now.toISOString();
  const previous = new Map(existing.steps.map(s => [stepKey(s), s]));
  const planned = new Set(plan.steps.map(stepKey));

  const steps: JournalStep[] = plan.steps.map(s => {
    const key = stepKey(s);
    const prev = previous.get(key);
    if (!prev) {
      return { kind: s.kind, contract: s.contract, symbol: s.symbol, amount: s.amount, status: "pending", at: ts };
    }
    if (prev.status === "done" && prev.amount === s.amount) {
      return { ...prev, at: ts };
    }
    // Amount changed or the step previously failed → retry with the new amount.
    return { ...prev, amount: s.amount, status: "pending", error: undefined, hash: undefined, at: ts };
  });

  for (const prev of existing.steps) {
    if (!planned.has(stepKey(prev)) && prev.status !== "skipped") {
      steps.push({ ...prev, status: "skipped", at: ts });
    }
  }

  return { ...existing, updatedAt: ts, steps };
}

/** Record the outcome of one step. Returns a new journal (never mutates). */
export function markStep(
  journal: MigrationJournal,
  key: string,
  status: StepStatus,
  opts: { hash?: string; error?: string; now?: Date } = {},
): MigrationJournal {
  const ts = (opts.now ?? new Date()).toISOString();
  let found = false;
  const steps = journal.steps.map(s => {
    if (stepKey(s) !== key) return s;
    found = true;
    return {
      ...s,
      status,
      hash: opts.hash ?? s.hash,
      error: opts.error,
      at: ts,
    };
  });
  if (!found) throw new Error(`no journal step for ${key}`);
  return { ...journal, updatedAt: ts, steps };
}

export function journalProgress(journal: MigrationJournal): {
  done: number;
  total: number;
  failed: number;
  complete: boolean;
} {
  const total = journal.steps.length;
  const done = journal.steps.filter(s => s.status === "done").length;
  const failed = journal.steps.filter(s => s.status === "failed").length;
  const open = journal.steps.filter(s => s.status === "pending" || s.status === "failed").length;
  return { done, total, failed, complete: total > 0 && open === 0 };
}
