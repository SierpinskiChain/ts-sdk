import { describe, expect, test } from "bun:test";
import { meetsKyc, normalizeKycLevel, resolveKyc } from "./kyc.js";
import type { SierpinskiClient } from "./client.js";

function fakeClient(respond: (method: string, params: Record<string, unknown>) => unknown) {
  return {
    async rpc(method: string, params: Record<string, unknown>) {
      return respond(method, params);
    },
  } as unknown as SierpinskiClient;
}

describe("kyc", () => {
  test("normalises the node's lowercase levels into Title Case", () => {
    expect(normalizeKycLevel("none")).toBe("None");
    expect(normalizeKycLevel("basic")).toBe("Basic");
    expect(normalizeKycLevel("standard")).toBe("Standard");
    expect(normalizeKycLevel("enhanced")).toBe("Enhanced");
    expect(normalizeKycLevel("institutional")).toBe("Institutional");
    expect(normalizeKycLevel("ENHANCED")).toBe("Enhanced");
    expect(normalizeKycLevel(undefined)).toBe("None");
    expect(normalizeKycLevel(7)).toBe("None");
    expect(normalizeKycLevel("bogus")).toBe("None");
  });

  test("resolveKyc maps the node response and defaults missing fields", async () => {
    const client = fakeClient(() => ({
      address: "alice.sp",
      kyc: "enhanced",
      jurisdiction: "unrestricted",
      frozen: false,
      daily_limit: 10_000_000,
      daily_used: 2_000_000,
    }));
    const info = await resolveKyc(client, "alice.sp");
    expect(info).toEqual({
      address: "alice.sp",
      kyc: "Enhanced",
      jurisdiction: "unrestricted",
      frozen: false,
      dailyLimit: 10_000_000,
      dailyUsed: 2_000_000,
    });
  });

  test("resolveKyc handles an address with no record", async () => {
    const client = fakeClient(() => ({ address: "bob.sp", kyc: "none", jurisdiction: "unrestricted" }));
    const info = await resolveKyc(client, "bob.sp");
    expect(info?.kyc).toBe("None");
    expect(info?.frozen).toBe(false);
    expect(info?.dailyLimit).toBe(0);
  });

  test("meetsKyc compares normalised levels (the old mapping always failed)", async () => {
    const as = (kyc: string, frozen = false) =>
      fakeClient(() => ({ address: "x.sp", kyc, jurisdiction: "unrestricted", frozen }));

    expect(await meetsKyc(as("standard"), "x.sp", "Standard")).toBe(true);
    expect(await meetsKyc(as("enhanced"), "x.sp", "Standard")).toBe(true);
    expect(await meetsKyc(as("enhanced"), "x.sp", "Enhanced")).toBe(true);
    expect(await meetsKyc(as("basic"), "x.sp", "Standard")).toBe(false);
    expect(await meetsKyc(as("none"), "x.sp", "Standard")).toBe(false);
    expect(await meetsKyc(as("institutional"), "x.sp", "Enhanced")).toBe(true);
    expect(await meetsKyc(as("enhanced", true), "x.sp", "Enhanced")).toBe(false);
  });
});
