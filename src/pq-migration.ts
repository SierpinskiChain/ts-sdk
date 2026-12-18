/**
 * v2 (or v1) → v3 account migration planner and journal (P23-T13).
 *
 * Scope: only state that a signed transaction can move.
 *
 * | State | Movable by this tool | How |
 * |---|---|---|
 * | Native SPC (available) | yes | PQ self-transfer (v3/v4 envelope) |
 * | SRC-20 token balances (`bal:<addr>`) | yes | signed `callContract` `transfer` |
 * | Native SPC locked as stake | no | unstake first |
 * | Operator stake registry (u64 keyed) | no | re-stake from the v3 key |
 * | Contract roles / allowances | no | re-grant against the v3 address |
 * | KYC SBTs | no | issuer re-issues |
 *
 * Token moves still use the Ed25519 caller-auth path (`verifyContractCallerAuth`
 * only accepts Ed25519 today), even though the native move uses a PQ envelope.
 * This is documented in `docs/pq-migration-runbook.md`.
 */
import {
  amountAfterFee,
  contractCallMessage,
  tokenTransferArgs,
  transferFee,
  DEFAULT_FEE_BP,
  V1_ADDRESS_LEN,
  V2_FULL_LEN,
  type StepStatus,
  type TokenHolding,
} from "./legacy-migration.js";

/** 44 Base58 chars + ".sp". */
export const V3_FULL_LEN = 47;

export interface PqMigrationInput {
  /** Existing v1 (15) or v2 (25) address that holds the funds. */
  source: string;
  /** New v3 (47) address derived from the same mnemonic. */
  target: string;
  /** Spendable native balance in μSPC (decimal string). */
  nativeAvailable: string;
  /** Native balance locked as stake in μSPC (reported, not moved). */
  nativeStaked?: string;
  tokens?: TokenHolding[];
  /** Fee in basis points; pass 0 on a zero-fee chain. */
  feeBp?: number;
}

export type PqStepKind = "native" | "token";

export interface PqMigrationStep {
  kind: PqStepKind;
  label: string;
  contract?: string;
  symbol?: string;
  /** Raw amount to move (μSPC for native, token units for tokens). */
  amount: string;
}

export interface PqMigrationPlan {
  source: string;
  target: string;
  feeBp: number;
  steps: PqMigrationStep[];
  /** Reasons a move cannot be planned at all (never silently dropped). */
  blocked: string[];
  /** State this tool cannot move; surfaced for the operator. */
  warnings: string[];
}

function isRawInteger(s: string): boolean {
  return /^[0-9]+$/.test(s) && s.length > 0;
}

function isSourceAddress(a: string): boolean {
  return (a.length === V1_ADDRESS_LEN || a.length === V2_FULL_LEN) && a.endsWith(".sp");
}

function isV3Address(a: string): boolean {
  return a.length === V3_FULL_LEN && a.endsWith(".sp");
}

/**
 * Build an ordered PQ migration plan. Pure: no I/O, safe to snapshot in tests.
 */
export function planPqMigration(input: PqMigrationInput): PqMigrationPlan {
  const feeBp = input.feeBp ?? DEFAULT_FEE_BP;
  const plan: PqMigrationPlan = {
    source: input.source,
    target: input.target,
    feeBp,
    steps: [],
    blocked: [],
    warnings: [],
  };

  if (!isSourceAddress(input.source)) {
    plan.blocked.push(
      `source ${input.source || "<empty>"} is not a v1/v2 address (${V1_ADDRESS_LEN} or ${V2_FULL_LEN} chars + .sp)`,
    );
  }
  if (!isV3Address(input.target)) {
    plan.blocked.push(`target ${input.target || "<empty>"} is not a v3 address (${V3_FULL_LEN} chars + .sp)`);
  }
  if (plan.blocked.length > 0) return plan;
  if (input.source === input.target) plan.blocked.push("source and target are the same address");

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
      `${staked}μ is locked as stake; unstake first, then re-stake from the v3 address`,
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

  if (plan.steps.some((s) => s.kind === "token")) {
    plan.warnings.push(
      "token moves use Ed25519 caller auth (the contract path is not PQ yet) and require an SRC-20 `transfer` method",
    );
  }
  plan.warnings.push(
    "contract roles, allowances and KYC SBTs are keyed by address and are NOT moved",
  );

  return plan;
}

/** Args string the SRC-20 `transfer` entrypoint parses: `"{to}|{raw}"`. */
export { contractCallMessage, tokenTransferArgs };

// ── Journal ───────────────────────────────────────────────────────────────────

export interface PqJournalStep {
  kind: PqStepKind;
  contract?: string;
  symbol?: string;
  amount: string;
  status: StepStatus;
  hash?: string;
  error?: string;
  at?: string;
}

export interface PqMigrationJournal {
  version: 1;
  source: string;
  target: string;
  chainId: string;
  startedAt: string;
  updatedAt: string;
  steps: PqJournalStep[];
}

/** Stable identity of a step across re-plans. */
export function pqStepKey(step: { kind: PqStepKind; contract?: string }): string {
  return step.kind === "token" ? `token:${step.contract}` : "native";
}

export function newPqJournal(
  plan: PqMigrationPlan,
  chainId: bigint | string | number,
  now: Date = new Date(),
): PqMigrationJournal {
  const ts = now.toISOString();
  return {
    version: 1,
    source: plan.source,
    target: plan.target,
    chainId: String(chainId),
    startedAt: ts,
    updatedAt: ts,
    steps: plan.steps.map((s) => ({
      kind: s.kind,
      contract: s.contract,
      symbol: s.symbol,
      amount: s.amount,
      status: "pending" as const,
    })),
  };
}

/**
 * Merge a fresh plan into an existing journal. Refuses a mismatched source or
 * target; keeps `done` steps with an unchanged amount (idempotent resume);
 * resets changed/failed steps to `pending`; marks vanished steps `skipped`.
 */
export function resumePqJournal(
  existing: PqMigrationJournal,
  plan: PqMigrationPlan,
  now: Date = new Date(),
): PqMigrationJournal {
  if (existing.source !== plan.source || existing.target !== plan.target) {
    throw new Error(
      `journal is for ${existing.source} → ${existing.target}, not ${plan.source} → ${plan.target}`,
    );
  }
  const ts = now.toISOString();
  const previous = new Map(existing.steps.map((s) => [pqStepKey(s), s]));
  const planned = new Set(plan.steps.map(pqStepKey));

  const steps: PqJournalStep[] = plan.steps.map((s) => {
    const key = pqStepKey(s);
    const prev = previous.get(key);
    if (!prev) {
      return { kind: s.kind, contract: s.contract, symbol: s.symbol, amount: s.amount, status: "pending", at: ts };
    }
    if (prev.status === "done" && prev.amount === s.amount) return { ...prev, at: ts };
    return { ...prev, amount: s.amount, status: "pending", error: undefined, hash: undefined, at: ts };
  });

  for (const prev of existing.steps) {
    if (!planned.has(pqStepKey(prev)) && prev.status !== "skipped") {
      steps.push({ ...prev, status: "skipped", at: ts });
    }
  }

  return { ...existing, updatedAt: ts, steps };
}

/** Record the outcome of one step. Returns a new journal (never mutates). */
export function markPqStep(
  journal: PqMigrationJournal,
  key: string,
  status: StepStatus,
  opts: { hash?: string; error?: string; now?: Date } = {},
): PqMigrationJournal {
  const ts = (opts.now ?? new Date()).toISOString();
  let found = false;
  const steps = journal.steps.map((s) => {
    if (pqStepKey(s) !== key) return s;
    found = true;
    return { ...s, status, hash: opts.hash ?? s.hash, error: opts.error, at: ts };
  });
  if (!found) throw new Error(`no journal step for ${key}`);
  return { ...journal, updatedAt: ts, steps };
}

export function pqJournalProgress(journal: PqMigrationJournal): {
  done: number;
  total: number;
  failed: number;
  complete: boolean;
} {
  const total = journal.steps.length;
  const done = journal.steps.filter((s) => s.status === "done").length;
  const failed = journal.steps.filter((s) => s.status === "failed").length;
  const open = journal.steps.filter((s) => s.status === "pending" || s.status === "failed").length;
  return { done, total, failed, complete: total > 0 && open === 0 };
}
