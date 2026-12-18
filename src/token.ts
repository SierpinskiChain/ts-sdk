import type { SierpinskiClient } from "./client.js";

export interface TokenInfo {
  address: string; // .sp contract address
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: string;
}

/**
 * SRC-20 Token Client — high-level API for fungible token contracts.
 * All methods call the WASM contract via the Sierpinski node's RPC.
 */
export class TokenClient {
  constructor(
    private client: SierpinskiClient,
    public readonly address: string, // .sp contract address
  ) {}

  /** Read a contract state key (unauthenticated). */
  private async query(key: string): Promise<string | null> {
    const result = await this.client.rpc<{ found?: boolean; value?: string }>(
      "queryContract",
      { contract_address: this.address, key },
    );
    return result.found ? (result.value ?? null) : null;
  }

  /**
   * Invoke a WASM contract export via `callContract`. The node's WASM path is
   * selected by `method` (not `action`) and returns the export's output in
   * `result`. Mutations still require the node's signed-caller envelope; reads
   * should use {@link query} instead.
   */
  private async call(fn: string, args: string): Promise<number> {
    const result = await this.client.rpc<{
      result?: string | number;
      output?: string;
      accepted?: boolean;
    }>("callContract", {
      contract_address: this.address,
      method: fn,
      args,
    });
    if (typeof result.result === "number") return result.result;
    if (typeof result.result === "string") return parseInt(result.result, 10) || 0;
    if (result.output != null) return parseInt(result.output, 10) || 0;
    return 0;
  }

  /** Initialize the token contract (admin only, call once) */
  async init(rootAddress: string): Promise<number> {
    return this.call("init", rootAddress);
  }

  /** Get balance of an address (reads the contract's `bal:{addr}` key). */
  async balanceOf(address: string): Promise<bigint> {
    return BigInt((await this.query(`bal:${address}`)) ?? "0");
  }

  /** Get total supply (reads the contract's `total_supply` key). */
  async totalSupply(): Promise<bigint> {
    return BigInt((await this.query("total_supply")) ?? "0");
  }

  /** Transfer tokens */
  async transfer(to: string, amount: string | bigint): Promise<number> {
    return this.call("transfer", `${to}|${amount}`);
  }

  /** Mint tokens (requires minter role) */
  async mint(to: string, amount: string | bigint): Promise<number> {
    return this.call("mint", `${to}|${amount}`);
  }

  /** Burn tokens */
  async burn(amount: string | bigint): Promise<number> {
    return this.call("burn", `${amount}`);
  }

  /** Approve spender */
  async approve(spender: string, amount: string | bigint): Promise<number> {
    return this.call("approve", `${spender}|${amount}`);
  }

  /** Transfer from an approved address */
  async transferFrom(
    from: string,
    to: string,
    amount: string | bigint,
  ): Promise<number> {
    return this.call("transferFrom", `${from}|${to}|${amount}`);
  }

  /** Pause all transfers (admin) */
  async pause(): Promise<number> {
    return this.call("pause", "");
  }

  /** Unpause transfers (admin) */
  async unpause(): Promise<number> {
    return this.call("unpause", "");
  }

  /** Freeze an address (admin) */
  async freeze(address: string): Promise<number> {
    return this.call("freeze", address);
  }

  /** Unfreeze an address (admin) */
  async unfreeze(address: string): Promise<number> {
    return this.call("unfreeze", address);
  }

  /** Get token info (name, symbol, decimals) from the contract's KV state. */
  async getInfo(): Promise<TokenInfo> {
    const [name, symbol, decimalsRaw, supply] = await Promise.all([
      this.query("name"),
      this.query("symbol"),
      this.query("decimals"),
      this.query("total_supply"),
    ]);
    const parsed = decimalsRaw != null ? parseInt(decimalsRaw, 10) : 6;
    return {
      address: this.address,
      name: name ?? "SRC-20 Token",
      symbol: symbol ?? "TOKEN",
      decimals: Number.isFinite(parsed) ? parsed : 6,
      totalSupply: supply ?? "0",
    };
  }
}

/**
 * Create a TokenClient for a deployed SRC-20 token contract.
 */
export function tokenClient(
  client: SierpinskiClient,
  contractAddress: string,
): TokenClient {
  return new TokenClient(client, contractAddress);
}
