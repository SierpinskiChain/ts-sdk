import { normalizeNodeUrl, SierpinskiClient } from "./client.js";
import { contractCodeHash, wasmToBase64 } from "./contract-code.js";
import type {
  CallParams,
  CallResult,
  ContractCallParams,
  ContractCallResult,
  ContractClientConfig,
  ContractEvent,
  ContractEventFilter,
  ContractEventHandler,
  ContractInfo,
  ContractQueryParams,
  ContractQueryResult,
  DeployParams,
  DeployResult,
  QueryParams,
  QueryResult,
  UnsubscribeFn,
  WasmDeployParams,
  WasmDeployResult,
} from "./contract-types.js";

function toContractEvent(raw: unknown): ContractEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const eventName = typeof obj.event === "string" ? obj.event : typeof obj.type === "string" ? obj.type : "";
  if (eventName !== "contract_event" && eventName !== "contract") return null;
  const data =
    obj.data && typeof obj.data === "object"
      ? (obj.data as Record<string, unknown>)
      : (obj as Record<string, unknown>);
  return {
    event: eventName,
    contract: typeof data.contract === "string" ? data.contract : undefined,
    key: typeof data.key === "string" ? data.key : undefined,
    value: typeof data.value === "string" ? data.value : undefined,
    data,
    raw,
  };
}

function matchesFilter(event: ContractEvent, filter: ContractEventFilter): boolean {
  if (filter.event && filter.event !== event.event) return false;
  if (filter.contract && filter.contract !== event.contract) return false;
  if (filter.key && filter.key !== event.key) return false;
  return true;
}

function compact(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ContractClient {
  readonly #sdk: SierpinskiClient;
  readonly #cfg: Required<Pick<ContractClientConfig, "wsUrl" | "contractEventTopic">>;
  #ws: WebSocket | null = null;
  #handlers = new Set<{ filter: ContractEventFilter; handler: ContractEventHandler }>();

  constructor(config: ContractClientConfig) {
    this.#sdk = new SierpinskiClient(config);
    this.#cfg = {
      wsUrl: config.wsUrl ?? normalizeNodeUrl(config.nodeUrl).replace(/^http/, "ws") + "/ws",
      contractEventTopic: config.contractEventTopic ?? "contract_events",
    };
  }

  /**
   * Deploy WASM bytecode. The node stores the code in the contract's KV
   * namespace and derives the address from `pubkey + contract` (or the caller
   * address when no pubkey is supplied).
   *
   * Verification is on by default: after the deploy RPC returns, the client
   * polls `getContract` until the reported `bytecode_hash` matches the bytes it
   * sent. Pass `verify: false` when the node or test double does not implement
   * `getContract`.
   */
  async deployWasm(params: WasmDeployParams): Promise<WasmDeployResult> {
    const codeHash = contractCodeHash(params.wasm);
    const body = compact({
      contract: params.contract,
      name: params.name ?? params.contract,
      wasm: wasmToBase64(params.wasm),
      caller: params.caller,
      pubkey: params.pubkey,
      symbol: params.symbol,
      decimals: params.decimals,
      max_supply:
        typeof params.maxSupply === "bigint" ? params.maxSupply.toString() : params.maxSupply,
      kind: params.kind,
      key: params.init?.key,
      value: params.init?.value,
      ...params.auth,
    });

    const deployed = await this.#sdk.rpc<{
      accepted: boolean;
      name?: string;
      contract_address?: string;
      contract?: string;
      tx_hash?: string;
      deployer?: string;
      keys?: number;
    }>("deployContract", body);

    const contractAddress = deployed.contract_address ?? deployed.contract ?? "";
    if (!deployed.accepted || contractAddress.length === 0) {
      throw new Error("deployContract did not return a contract address");
    }
    if (params.verify !== false) {
      await this.waitForCode(
        contractAddress,
        codeHash,
        params.verifyTimeoutMs,
        params.verifyIntervalMs,
      );
    }
    return {
      accepted: deployed.accepted,
      name: deployed.name,
      contract_address: contractAddress,
      tx_hash: deployed.tx_hash,
      deployer: deployed.deployer,
      keys: deployed.keys,
      code_hash: codeHash,
    };
  }

  /** Poll `getContract` until the node reports the expected bytecode hash. */
  async waitForCode(
    contract: string,
    expectedHash: string,
    timeoutMs = 15_000,
    intervalMs = 250,
  ): Promise<ContractInfo> {
    const deadline = Date.now() + timeoutMs;
    let last: ContractInfo | null = null;
    for (;;) {
      last = await this.getContract(contract);
      if (last.found && last.bytecode_hash === expectedHash) return last;
      if (Date.now() + intervalMs > deadline) break;
      await delay(intervalMs);
    }
    const saw = last?.bytecode_hash ? ` (node reported ${last.bytecode_hash})` : "";
    throw new Error(`contract ${contract} did not store bytecode ${expectedHash}${saw}`);
  }

  /** Execute a deployed WASM export. */
  async callMethod(params: ContractCallParams): Promise<ContractCallResult> {
    const raw = params as unknown as Record<string, unknown>;
    if (raw.wasm_code !== undefined || raw.wasmCode !== undefined) {
      throw new Error(
        "callMethod does not accept wasm_code; deploy the contract and call its stored bytecode",
      );
    }
    const body = compact({
      contract_address: params.contract,
      method: params.method,
      args: params.args ?? "",
      caller: params.caller,
      ...params.auth,
    });
    return this.#sdk.rpc<ContractCallResult>("callContract", body);
  }

  /** Read a contract KV key without executing bytecode. */
  async queryKey(params: ContractQueryParams): Promise<ContractQueryResult> {
    const result = await this.#sdk.rpc<{
      accepted: boolean;
      contract_address?: string;
      contract?: string;
      key: string;
      found: boolean;
      value?: string;
    }>("queryContract", {
      contract_address: params.contract,
      key: params.key,
    });
    const address = result.contract_address ?? result.contract ?? params.contract;
    return { ...result, contract_address: address, contract: address };
  }

  /** Contract metadata, including the deployed bytecode hash. */
  async getContract(contract: string): Promise<ContractInfo> {
    return this.#sdk.rpc<ContractInfo>("getContract", { address: contract });
  }

  // ── Legacy KV-only methods (kept for existing callers) ────────────────────

  async deploy(params: DeployParams): Promise<DeployResult> {
    const result = await this.#sdk.rpc<Omit<DeployResult, "contract"> & { contract_address?: string; contract?: string }>(
      "deployContract",
      params,
    );
    const address = result.contract_address ?? result.contract ?? "";
    return { ...result, contract: address, contract_address: address };
  }

  async call(params: CallParams): Promise<CallResult> {
    const result = await this.#sdk.rpc<CallResult & { contract_address?: string }>(
      "callContract",
      params,
    );
    const address = result.contract_address ?? result.contract;
    return { ...result, contract: address, contract_address: address };
  }

  async query(params: QueryParams): Promise<QueryResult> {
    const result = await this.#sdk.rpc<Omit<QueryResult, "contract"> & { contract_address?: string; contract?: string }>(
      "queryContract",
      params,
    );
    const address = result.contract_address ?? result.contract ?? params.contract;
    return { ...result, contract: address, contract_address: address };
  }

  subscribeEvents(
    filter: ContractEventFilter,
    handler: ContractEventHandler,
  ): UnsubscribeFn {
    this.#handlers.add({ filter, handler });
    this.#ensureWs();
    return () => {
      for (const entry of this.#handlers) {
        if (entry.handler === handler) {
          this.#handlers.delete(entry);
          break;
        }
      }
      if (this.#handlers.size === 0) {
        this.disconnect();
      }
    };
  }

  #ensureWs(): void {
    if (this.#ws) return;
    const ws = new WebSocket(this.#cfg.wsUrl);
    this.#ws = ws;

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          action: "subscribe",
          topic: this.#cfg.contractEventTopic,
        }),
      );
    };

    ws.onmessage = (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(String(ev.data));
        const event = toContractEvent(parsed);
        if (!event) return;
        for (const entry of this.#handlers) {
          if (matchesFilter(event, entry.filter)) {
            entry.handler(event);
          }
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      this.#ws = null;
    };
  }

  disconnect(): void {
    this.#ws?.close();
    this.#ws = null;
  }
}
