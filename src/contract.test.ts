import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import { blake3 } from "@noble/hashes/blake3";
import {
  ContractClient,
  contractCodeHash,
  generateTypeScriptBindings,
  parseContractAbi,
  toWasmBytes,
} from "./contract.js";

const WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const WASM_B64 = btoa(String.fromCharCode(...WASM));

function rpcOk<T>(result: T): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function requestBody(fetchMock: ReturnType<typeof mock>): {
  method: string;
  params: Record<string, unknown>;
} {
  const call = fetchMock.mock.calls[0] as [string, RequestInit];
  return JSON.parse(call[1].body as string) as {
    method: string;
    params: Record<string, unknown>;
  };
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("contract code helpers", () => {
  test("contractCodeHash matches the node's blake3 hash", () => {
    expect(contractCodeHash(WASM)).toBe(hex(blake3(WASM)));
  });

  test("toWasmBytes accepts bytes, ArrayBuffer and base64", () => {
    expect(toWasmBytes(WASM)).toEqual(WASM);
    expect(toWasmBytes(WASM.buffer.slice(0))).toEqual(WASM);
    expect(toWasmBytes(WASM_B64)).toEqual(WASM);
  });

  test("toWasmBytes rejects a payload without the wasm magic", () => {
    expect(() => toWasmBytes(new Uint8Array([1, 2, 3, 4]))).toThrow(
      /wasm/i,
    );
  });
});

describe("contract ABI", () => {
  test("parses JSON and derives KV keys from query prefixes", () => {
    const abi = parseContractAbi(
      JSON.stringify({
        name: "counter",
        methods: [
          { name: "increment", mode: "call" },
          { name: "query_count", mode: "query" },
        ],
      }),
    );
    expect(abi.name).toBe("counter");
    expect(abi.methods[1]).toEqual({
      name: "query_count",
      mode: "query",
      key: "count",
    });
  });

  test("generated bindings use callMethod and queryKey", () => {
    const abi = parseContractAbi({
      methods: [
        { name: "increment", mode: "call" },
        { name: "count", mode: "query", key: "count" },
      ],
    });
    const source = generateTypeScriptBindings(abi, { contract: "counter" });
    expect(source).toContain("callMethod");
    expect(source).toContain('method: "increment"');
    expect(source).toContain("queryKey");
    expect(source).toContain('key: "count"');
  });

  test("generated binding names tolerate non-identifier contract names", () => {
    const abi = parseContractAbi({ methods: [] });
    const source = generateTypeScriptBindings(abi, { contract: "my-counter" });
    expect(source).toContain("createMy_counterBindings");
  });
});

describe("ContractClient WASM surface", () => {
  let contracts: ContractClient;
  let fetchMock: ReturnType<typeof mock>;

  beforeEach(() => {
    contracts = new ContractClient({ nodeUrl: "http://localhost:40410" });
    fetchMock = mock(global.fetch);
    global.fetch = fetchMock as unknown as typeof global.fetch;
  });

  afterEach(() => {
    global.fetch = fetch;
    contracts.disconnect();
  });

  test("deployWasm sends base64 bytecode without caller-supplied code on calls", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({
        accepted: true,
        name: "counter",
        contract_address: "counter.sp",
        tx_hash: "deploy-tx",
        deployer: "owner.sp",
        keys: 0,
      }),
    );

    const result = await contracts.deployWasm({
      contract: "counter",
      wasm: WASM,
      verify: false,
    });

    const body = requestBody(fetchMock);
    expect(body.method).toBe("deployContract");
    expect(body.params.name).toBe("counter");
    expect(body.params.wasm).toBe(WASM_B64);
    expect(result.contract_address).toBe("counter.sp");
    expect(result.code_hash).toBe(contractCodeHash(WASM));
  });

  test("deployWasm can verify the stored bytecode hash", async () => {
    fetchMock
      .mockResolvedValueOnce(
        rpcOk({
          accepted: true,
          name: "counter",
          contract_address: "counter.sp",
          tx_hash: "deploy-tx",
          deployer: "owner.sp",
          keys: 0,
        }),
      )
      .mockResolvedValueOnce(
        rpcOk({
          found: true,
          address: "counter.sp",
          name: "counter",
          bytecode_hash: contractCodeHash(WASM),
        }),
      );

    const result = await contracts.deployWasm({
      contract: "counter",
      wasm: WASM,
    });

    expect(result.contract_address).toBe("counter.sp");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = JSON.parse(
      (fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string,
    ) as { method: string; params: { address: string } };
    expect(second.method).toBe("getContract");
    expect(second.params.address).toBe("counter.sp");
  });

  test("callMethod sends the method, args and caller, never wasm_code", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({
        accepted: true,
        contract_address: "counter.sp",
        method: "increment",
        tx_hash: "call-tx",
        result: "1",
      }),
    );

    const result = await contracts.callMethod({
      contract: "counter.sp",
      method: "increment",
      args: "",
      caller: "owner.sp",
    });

    const body = requestBody(fetchMock);
    expect(body.method).toBe("callContract");
    expect(body.params.contract_address).toBe("counter.sp");
    expect(body.params.method).toBe("increment");
    expect(body.params.args).toBe("");
    expect(body.params.caller).toBe("owner.sp");
    expect(body.params.wasm_code).toBeUndefined();
    expect(result.result).toBe("1");
  });

  test("callMethod refuses a caller-supplied wasm_code", async () => {
    await expect(
      contracts.callMethod({
        contract: "counter.sp",
        method: "increment",
        caller: "owner.sp",
        wasm_code: WASM_B64,
      } as never),
    ).rejects.toThrow(/wasm_code/);
  });

  test("queryKey reads a KV key and normalises the contract field", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({
        accepted: true,
        contract_address: "counter.sp",
        key: "count",
        found: true,
        value: "7",
      }),
    );

    const result = await contracts.queryKey({
      contract: "counter.sp",
      key: "count",
    });

    const body = requestBody(fetchMock);
    expect(body.method).toBe("queryContract");
    expect(body.params.contract_address).toBe("counter.sp");
    expect(body.params.key).toBe("count");
    expect(result.contract).toBe("counter.sp");
    expect(result.value).toBe("7");
  });

  test("getContract returns bytecode info", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({
        found: true,
        address: "counter.sp",
        name: "counter",
        owner: "owner.sp",
        bytecode_hash: contractCodeHash(WASM),
      }),
    );

    const info = await contracts.getContract("counter.sp");
    expect(info.bytecode_hash).toBe(contractCodeHash(WASM));
    const body = requestBody(fetchMock);
    expect(body.method).toBe("getContract");
    expect(body.params.address).toBe("counter.sp");
  });
});
