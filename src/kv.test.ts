import { describe, expect, test } from "bun:test";
import { KvStore } from "./kv.js";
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

describe("KvStore", () => {
  test("setKey sends the node's key/value shape", async () => {
    const { client, calls } = fakeClient(() => ({ accepted: true, tx_hash: "abc" }));
    const kv = new KvStore(client, "abc.sp");
    const n = await kv.setKey("foo", "bar");
    expect(calls[0]).toEqual({
      method: "callContract",
      params: { contract_address: "abc.sp", key: "foo", value: "bar" },
    });
    expect(n).toBe(1);
  });

  test("getKey reads the queryContract value", async () => {
    const { client, calls } = fakeClient(() => ({ accepted: true, found: true, value: "bar" }));
    const kv = new KvStore(client, "abc.sp");
    expect(await kv.getKey("foo")).toBe("bar");
    expect(calls[0]).toEqual({
      method: "queryContract",
      params: { contract_address: "abc.sp", key: "foo" },
    });
  });

  test("getKey returns null when the key is absent", async () => {
    const { client } = fakeClient(() => ({ accepted: false, found: false }));
    const kv = new KvStore(client, "abc.sp");
    expect(await kv.getKey("missing")).toBeNull();
  });

  test("incrCounter reads then writes the next value", async () => {
    const values = new Map<string, string>();
    const { client } = fakeClient((method, params) => {
      const key = String(params.key);
      if (method === "queryContract") {
        const v = values.get(key);
        return v === undefined ? { found: false } : { found: true, value: v };
      }
      values.set(key, String(params.value));
      return { accepted: true };
    });
    const kv = new KvStore(client, "abc.sp");
    expect(await kv.incrCounter("count")).toBe(1);
    expect(await kv.incrCounter("count")).toBe(2);
    expect(values.get("count")).toBe("2");
  });
});
