/**
 * KYC utilities — resolve compliance status for a Sierpinski address.
 *
 * Usage:
 *   import { resolveKyc } from "@sierpinskichain/sdk/kyc";
 *   const info = await resolveKyc(client, "user.sp");
 */

import type { SierpinskiClient } from "./client.js";

/**
 * On-chain KYC level. The node reports lowercase (`none`, `basic`, …); this
 * SDK normalises them to the Title-Case form below so the type is stable.
 */
export type KycLevel = "None" | "Basic" | "Standard" | "Enhanced" | "Institutional";

export interface KycInfo {
  address: string;
  kyc: KycLevel;
  jurisdiction: string;
  frozen: boolean;
  dailyLimit: number;
  dailyUsed: number;
}

const NODE_LEVEL_TO_KYC: Record<string, KycLevel> = {
  none: "None",
  basic: "Basic",
  standard: "Standard",
  enhanced: "Enhanced",
  institutional: "Institutional",
};

/** Rank of each level, used by {@link meetsKyc}. */
const KYC_LEVELS: Record<KycLevel, number> = {
  None: 0,
  Basic: 1,
  Standard: 2,
  Enhanced: 3,
  Institutional: 4,
};

/** Normalise the node's lowercase level into a {@link KycLevel}. */
export function normalizeKycLevel(raw: unknown): KycLevel {
  if (typeof raw !== "string") return "None";
  return NODE_LEVEL_TO_KYC[raw.trim().toLowerCase()] ?? "None";
}

/** Fetch on-chain compliance/KYC status for an address. */
export async function resolveKyc(
  client: SierpinskiClient,
  address: string,
): Promise<KycInfo | null> {
  try {
    const raw = await client.rpc<Record<string, unknown>>("getCompliance", { address });
    if (!raw) return null;
    return {
      address: (raw.address as string) ?? address,
      kyc: normalizeKycLevel(raw.kyc),
      jurisdiction: (raw.jurisdiction as string) ?? "Unknown",
      frozen: (raw.frozen as boolean) ?? false,
      dailyLimit: (raw.daily_limit as number) ?? 0,
      dailyUsed: (raw.daily_used as number) ?? 0,
    };
  } catch {
    return null;
  }
}

/** Quick check: does the address have at least the given KYC level? */
export async function meetsKyc(
  client: SierpinskiClient,
  address: string,
  minLevel: "Standard" | "Enhanced",
): Promise<boolean> {
  const info = await resolveKyc(client, address);
  if (!info || info.frozen) return false;
  return KYC_LEVELS[info.kyc] >= KYC_LEVELS[minLevel];
}
