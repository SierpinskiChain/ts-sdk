import type { SierpinskiClient } from "./client.js";

/**
 * KVStore — simple key-value contract interaction.
 * All apps use setKey/getKey/incrCounter as the universal contract storage pattern.
 */
export class KvStore {
  constructor(
    private client: SierpinskiClient,
    public readonly address: string,
  ) {}

  /** Write a key-value pair to contract state. Returns 1 when accepted. */
  async setKey(key: string, value: string): Promise<number> {
    const result = await this.client.rpc<{ accepted?: boolean }>(
      "callContract",
      { contract_address: this.address, key, value },
    );
    return result.accepted ? 1 : 0;
  }

  /** Read a key from contract state — returns null if not found. */
  async getKey(key: string): Promise<string | null> {
    const result = await this.client.rpc<{ found?: boolean; value?: string }>(
      "queryContract",
      { contract_address: this.address, key },
    );
    return result.found ? (result.value ?? null) : null;
  }

  /** Increment a counter in contract state */
  async incrCounter(key: string, delta: number = 1): Promise<number> {
    const current = parseInt((await this.getKey(key)) ?? "0", 10);
    const next = current + delta;
    await this.setKey(key, String(next));
    return next;
  }
}
