import { describe, expect, test } from "bun:test";
import {
  amountAfterFee,
  contractCallMessage,
  journalProgress,
  markStep,
  nativeMigrationPreimage,
  newJournal,
  planMigration,
  resumeJournal,
  stepKey,
  tokenTransferArgs,
  transferFee,
  type MigrationPlan,
} from "./legacy-migration.js";
import { transferPreimage } from "./domain.js";

const V1 = "57UwQ6QfKqgK.sp";
const V2 = "6twJ7NGdpFm73sgy4jbmtp.sp";

describe("legacy migration: fees", () => {
  test("amountAfterFee keeps amount + fee within the balance, and is maximal", () => {
    for (const raw of [1n, 999n, 1000n, 1001n, 1_000_000n, 123_456_789n, 2n ** 40n]) {
      const amount = amountAfterFee(raw, 10);
      expect(amount + transferFee(amount, 10) <= raw).toBe(true);
      // One more unit of amount must cost more than the balance.
      expect(amount + 1n + transferFee(amount + 1n, 10) > raw).toBe(true);
    }
  });

  test("fee can be disabled (zero-fee chains move the whole balance)", () => {
    expect(amountAfterFee(1_000_000n, 0)).toBe(1_000_000n);
    expect(transferFee(1_000_000n, 0)).toBe(0n);
  });

  test("non-positive balances plan nothing", () => {
    expect(amountAfterFee(0n)).toBe(0n);
    expect(amountAfterFee(-5n)).toBe(0n);
  });
});

describe("legacy migration: planning", () => {
  test("plans a native step and one step per positive token", () => {
    const plan = planMigration({
      v1: V1,
      v2: V2,
      nativeAvailable: "1000000",
      tokens: [
        { contract: "5XfdVY7rNu7a.sp", symbol: "MYRT", raw: "250" },
        { contract: "7uuENZNytLPEKBh9A84FgS.sp", symbol: "AUGR", raw: "0" },
      ],
    });
    expect(plan.blocked).toEqual([]);
    expect(plan.steps.map(s => s.kind)).toEqual(["native", "token"]);
    expect(plan.steps[0].amount).toBe(amountAfterFee(1_000_000n).toString());
    expect(plan.steps[1]).toMatchObject({
      contract: "5XfdVY7rNu7a.sp",
      symbol: "MYRT",
      amount: "250",
    });
  });

  test("reports locked stake instead of silently dropping it", () => {
    const plan = planMigration({ v1: V1, v2: V2, nativeAvailable: "10", nativeStaked: "500" });
    expect(plan.warnings.join(" ")).toContain("500");
    expect(plan.warnings.join(" ")).toMatch(/unstake/i);
  });

  test("blocks malformed addresses", () => {
    const plan = planMigration({ v1: "not-an-address", v2: "short.sp", nativeAvailable: "1" });
    expect(plan.steps).toEqual([]);
    expect(plan.blocked).toHaveLength(2);
  });

  test("warns when there is nothing spendable", () => {
    const plan = planMigration({ v1: V1, v2: V2, nativeAvailable: "0" });
    expect(plan.steps).toEqual([]);
    expect(plan.warnings.join(" ")).toMatch(/no spendable/i);
  });

  test("blocks when the balance cannot cover the fee", () => {
    // 200% fee: 1 μSPC cannot cover amount + fee.
    const plan = planMigration({ v1: V1, v2: V2, nativeAvailable: "1", feeBp: 20_000 });
    expect(plan.steps).toEqual([]);
    expect(plan.blocked.join(" ")).toMatch(/smaller than the transfer fee/i);
  });

  test("dust below the fee floor still moves in full", () => {
    // floor(amount * 10 / 10000) is 0 below 1000, so a 1 μSPC balance is free
    // to move and must not be reported as blocked.
    const plan = planMigration({ v1: V1, v2: V2, nativeAvailable: "1" });
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].amount).toBe("1");
    expect(plan.blocked).toEqual([]);
  });
});

describe("legacy migration: signing material", () => {
  test("token args are `{to}|{raw}`", () => {
    expect(tokenTransferArgs(V2, "42")).toBe(`${V2}|42`);
  });

  test("contract call message is the chain-bound node string", () => {
    const msg = contractCallMessage(
      "5XfdVY7rNu7a.sp",
      "transfer",
      `${V2}|42`,
      1700000000000,
      1700000000001,
      2,
    );
    expect(new TextDecoder().decode(msg)).toBe(
      `spc-contract-call-v1|2|5XfdVY7rNu7a.sp|transfer|${V2}|42|1700000000000|1700000000001`,
    );
  });

  test("native preimage is the chain-id bound v2 transfer preimage", () => {
    const a = nativeMigrationPreimage(1n, V1, V2, 100n, 7n);
    const b = transferPreimage(1n, V1, V2, 100n, 7n);
    expect(Array.from(a)).toEqual(Array.from(b));
  });
});

describe("legacy migration: journal", () => {
  const plan: MigrationPlan = planMigration({
    v1: V1,
    v2: V2,
    nativeAvailable: "100000",
    tokens: [{ contract: "5XfdVY7rNu7a.sp", symbol: "MYRT", raw: "10" }],
  });

  test("starts every step pending", () => {
    const j = newJournal(plan, 2n);
    expect(j.steps.map(s => s.status)).toEqual(["pending", "pending"]);
    expect(journalProgress(j)).toEqual({ done: 0, total: 2, failed: 0, complete: false });
  });

  test("resume keeps done steps with the same amount (idempotent)", () => {
    let j = newJournal(plan, 2n);
    j = markStep(j, "native", "done", { hash: "0xabc" });
    const resumed = resumeJournal(j, plan);
    const native = resumed.steps.find(s => stepKey(s) === "native")!;
    expect(native.status).toBe("done");
    expect(native.hash).toBe("0xabc");
  });

  test("resume re-opens a step when the on-chain amount changed", () => {
    let j = newJournal(plan, 2n);
    j = markStep(j, "native", "done", { hash: "0xabc" });
    const bigger = planMigration({ ...plan, nativeAvailable: "200000" });
    const resumed = resumeJournal(j, bigger);
    const native = resumed.steps.find(s => stepKey(s) === "native")!;
    expect(native.status).toBe("pending");
    expect(native.hash).toBeUndefined();
    expect(native.amount).toBe(amountAfterFee(200_000n).toString());
  });

  test("steps missing from a later plan are skipped", () => {
    let j = newJournal(plan, 2n);
    j = markStep(j, `token:5XfdVY7rNu7a.sp`, "done", { hash: "0xtok" });
    const nativeOnly = planMigration({ v1: V1, v2: V2, nativeAvailable: "100000" });
    const resumed = resumeJournal(j, nativeOnly);
    expect(resumed.steps.find(s => stepKey(s) === "token:5XfdVY7rNu7a.sp")?.status).toBe("skipped");
  });

  test("refuses to resume a journal for a different address pair", () => {
    const j = newJournal(plan, 2n);
    const other = planMigration({ v1: "3z6SpmTQhEmn.sp", v2: V2, nativeAvailable: "1" });
    expect(() => resumeJournal(j, other)).toThrow(/not/i);
  });

  test("failures are retried and recorded", () => {
    let j = newJournal(plan, 2n);
    j = markStep(j, "native", "failed", { error: "insufficient funds" });
    expect(journalProgress(j).failed).toBe(1);
    const retried = resumeJournal(j, plan);
    expect(retried.steps.find(s => stepKey(s) === "native")?.status).toBe("pending");
    expect(retried.steps.find(s => stepKey(s) === "native")?.error).toBeUndefined();
  });

  test("completion requires every step to be done or skipped", () => {
    let j = newJournal(plan, 2n);
    j = markStep(j, "native", "done", { hash: "0x1" });
    j = markStep(j, `token:5XfdVY7rNu7a.sp`, "skipped");
    expect(journalProgress(j).complete).toBe(true);
  });

  test("markStep rejects unknown steps", () => {
    expect(() => markStep(newJournal(plan, 2n), "token:unknown.sp", "done")).toThrow();
  });
});
