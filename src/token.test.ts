import { describe, expect, test } from "bun:test";
import { TokenClient } from "./token.js";
import type { SierpinskiClient } from "./client.js";

type RpcCall = { method: string; params: Record<string, unknown> };

function fakeClient(respond: (method: string, params: Record<string, unknown>) => unknown) {
  const calls: RpcCall[] = [];
  const client = {
    async rpc(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      return respond(method, params);
    },
  } as unknown as SierpinskiClient;
  return { client, calls };
}

describe("TokenClient", () => {
  test("balanceOf reads the bal: KV key (unsigned query)", async () => {
    const { client, calls } = fakeClient(() => ({ accepted: true, found: true, value: "5000000" }));
    const tc = new TokenClient(client, "tok.sp");
    expect((await tc.balanceOf("alice.sp")).toString()).toBe("5000000");
    expect(calls[0]).toEqual({
      method: "queryContract",
      params: { contract_address: "tok.sp", key: "bal:alice.sp" },
    });
  });

  test("totalSupply reads the total_supply KV key", async () => {
    const { client, calls } = fakeClient(() => ({ accepted: true, found: true, value: "1000000" }));
    const tc = new TokenClient(client, "tok.sp");
    expect((await tc.totalSupply()).toString()).toBe("1000000");
    expect(calls[0]).toEqual({
      method: "queryContract",
      params: { contract_address: "tok.sp", key: "total_supply" },
    });
  });

  test("transfer uses the WASM method/args shape", async () => {
    const { client, calls } = fakeClient(() => ({ accepted: true, result: "0" }));
    const tc = new TokenClient(client, "tok.sp");
    expect(await tc.transfer("bob.sp", 123n)).toBe(0);
    expect(calls[0]).toEqual({
      method: "callContract",
      params: { contract_address: "tok.sp", method: "transfer", args: "bob.sp|123" },
    });
  });

  test("getInfo reads name/symbol/decimals/supply from KV", async () => {
    const values: Record<string, string> = {
      name: "MYR Token",
      symbol: "MYRT",
      decimals: "6",
      total_supply: "42",
    };
    const { client } = fakeClient((_method, params) => {
      const key = String(params.key);
      return { found: key in values, value: values[key] };
    });
    const tc = new TokenClient(client, "tok.sp");
    const info = await tc.getInfo();
    expect(info).toMatchObject({
      address: "tok.sp",
      name: "MYR Token",
      symbol: "MYRT",
      decimals: 6,
      totalSupply: "42",
    });
  });
});
