import { describe, expect, test } from "bun:test";
import {
  markPqStep,
  newPqJournal,
  planPqMigration,
  pqJournalProgress,
  pqStepKey,
  resumePqJournal,
} from "./pq-migration.js";

const SOURCE = "6twJ7NGdpFm73sgy4jbmtp.sp"; // 25 chars (v2)
const TARGET = "1".repeat(44) + ".sp"; // 47 chars (v3)
const CHAIN = 2n;

describe("planPqMigration", () => {
  test("plans a native move with the fee deducted", () => {
    const plan = planPqMigration({ source: SOURCE, target: TARGET, nativeAvailable: "1001000", feeBp: 10 });
    expect(plan.blocked).toEqual([]);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].kind).toBe("native");
    // 1_001_000 - 0.1% = 1_000_000
    expect(plan.steps[0].amount).toBe("1000000");
  });

  test("needs no fee on a zero-fee chain", () => {
    const plan = planPqMigration({ source: SOURCE, target: TARGET, nativeAvailable: "500", feeBp: 0 });
    expect(plan.steps[0].amount).toBe("500");
  });

  test("blocks a non-v3 target and a same-address move", () => {
    expect(planPqMigration({ source: SOURCE, target: SOURCE, nativeAvailable: "10" }).blocked.length).toBeGreaterThan(0);
    expect(planPqMigration({ source: SOURCE, target: "alice.sp", nativeAvailable: "10" }).blocked[0]).toContain("v3");
  });

  test("reports stake and token moves", () => {
    const plan = planPqMigration({
      source: SOURCE,
      target: TARGET,
      nativeAvailable: "0",
      nativeStaked: "42",
      tokens: [{ contract: "5XfdVY7rNu7a.sp", symbol: "AUGR", raw: "900" }],
    });
    expect(plan.steps.some((s) => s.kind === "token")).toBe(true);
    expect(plan.warnings.join(" ")).toContain("locked as stake");
    expect(plan.warnings.join(" ")).toContain("Ed25519 caller auth");
  });
});

describe("PQ migration journal", () => {
  test("resumes idempotently and retries failed steps", () => {
    const plan = planPqMigration({ source: SOURCE, target: TARGET, nativeAvailable: "1001000" });
    let journal = newPqJournal(plan, CHAIN);
    journal = markPqStep(journal, "native", "done", { hash: "aa" });

    const resumed = resumePqJournal(journal, plan);
    expect(resumed.steps[0].status).toBe("done");
    expect(resumed.steps[0].hash).toBe("aa");
    expect(pqJournalProgress(resumed).complete).toBe(true);

    const changed = planPqMigration({ source: SOURCE, target: TARGET, nativeAvailable: "2002000" });
    const replanned = resumePqJournal(journal, changed);
    expect(replanned.steps[0].status).toBe("pending");
    expect(replanned.steps[0].hash).toBeUndefined();

    const failed = markPqStep(journal, pqStepKey({ kind: "native" }), "failed", { error: "nope" });
    expect(pqJournalProgress(failed).failed).toBe(1);
    expect(pqJournalProgress(failed).complete).toBe(false);
  });

  test("refuses a journal for a different target", () => {
    const plan = planPqMigration({ source: SOURCE, target: TARGET, nativeAvailable: "10", feeBp: 0 });
    const journal = newPqJournal(plan, CHAIN);
    const other = planPqMigration({ source: SOURCE, target: "2".repeat(44) + ".sp", nativeAvailable: "10", feeBp: 0 });
    expect(() => resumePqJournal(journal, other)).toThrow();
  });
});
