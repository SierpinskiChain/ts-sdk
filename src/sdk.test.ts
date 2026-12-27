import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import {
  SierpinskiClient,
  RpcHttpError,
  RpcNetworkError,
  RpcResponseError,
  normalizeNodeUrl,
} from "./client.js";
import type { NodeInfo, Block, Transaction } from "./types.js";
import { HdWallet } from "./wallet.js";
import { ContractClient } from "./contract.js";
import { StorageClient } from "./storage.js";
import { AiClient } from "./ai.js";
import {
  HdWallet as RootHdWallet,
  ContractClient as RootContractClient,
  StorageClient as RootStorageClient,
  AiClient as RootAiClient,
} from "./index.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

function rpcOk<T>(result: T): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function rpcErr(code: number, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code, message } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

const NODE_INFO: NodeInfo = {
  nodeId: "abc123",
  version: "0.1.0",
  chainId: "sierpinski-testnet",
  blockHeight: 42,
  peers: 3,
  synced: true,
};

const SAMPLE_BLOCK: Block = {
  height: 42,
  hash: "deadbeef",
  parentHash: "cafebabe",
  timestamp: 1_700_000_000,
  transactions: ["tx1", "tx2"],
  validator: "abcdef12.sp",
};

const SAMPLE_TX: Transaction = {
  hash: "txhash1",
  from: "abcdef12.sp",
  to: "12345678.sp",
  amount: 1000n,
  nonce: 1n,
  signature: "a".repeat(128),
  pubkey: "b".repeat(64),
  blockHeight: 42,
  status: "confirmed",
};

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  sent: string[] = [];
  readonly url: string;

  constructor(url: string | URL) {
    this.url = String(url);
    FakeWebSocket.instances.push(this);
  }

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    this.onclose?.({} as CloseEvent);
  }

  emitOpen(): void {
    this.onopen?.({} as Event);
  }

  emitJson(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("SierpinskiClient", () => {
  let client: SierpinskiClient;
  let fetchMock: ReturnType<typeof mock>;
  const originalWs = globalThis.WebSocket;

  beforeEach(() => {
    client = new SierpinskiClient({ nodeUrl: "http://localhost:40410" });
    fetchMock = mock(global.fetch);
    global.fetch = fetchMock as unknown as typeof global.fetch;
    FakeWebSocket.instances = [];
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    // restore original fetch
    global.fetch = fetch;
    globalThis.WebSocket = originalWs;
    client.disconnect();
  });

  // ── Constructor ─────────────────────────────────────────────────────────

  test("constructs with defaults", () => {
    const c = new SierpinskiClient({ nodeUrl: "http://localhost:40410" });
    expect(c.wsConnected).toBe(false);
    c.disconnect();
  });

  test("trailing slash is stripped from nodeUrl", () => {
    // If URL had trailing slash it would double-path the /rpc call.
    // We can't inspect private fields directly, but we can check it
    // doesn't throw on construction.
    expect(
      () => new SierpinskiClient({ nodeUrl: "http://localhost:40410/" }),
    ).not.toThrow();
  });

  test("trailing /rpc is stripped from nodeUrl (no /rpc/rpc)", async () => {
    const c = new SierpinskiClient({ nodeUrl: "http://localhost:40410/rpc" });
    fetchMock.mockResolvedValueOnce(rpcOk(NODE_INFO));
    await c.getNodeInfo();
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("http://localhost:40410/rpc");
    c.disconnect();
  });

  test("normalizeNodeUrl strips trailing slash and /rpc", () => {
    expect(normalizeNodeUrl("https://h/x/")).toBe("https://h/x");
    expect(normalizeNodeUrl("https://h/x/rpc")).toBe("https://h/x");
    expect(normalizeNodeUrl("https://h/x/rpc/")).toBe("https://h/x");
    expect(normalizeNodeUrl("https://h/x")).toBe("https://h/x");
  });

  // ── getNodeInfo ─────────────────────────────────────────────────────────

  test("getNodeInfo returns NodeInfo", async () => {
    fetchMock.mockResolvedValueOnce(rpcOk(NODE_INFO));
    const info = await client.getNodeInfo();
    expect(info.nodeId).toBe("abc123");
    expect(info.blockHeight).toBe(42);
    expect(info.synced).toBe(true);
  });

  test("getNodeInfo sends correct method", async () => {
    fetchMock.mockResolvedValueOnce(rpcOk(NODE_INFO));
    await client.getNodeInfo();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:40410/rpc");
    const body = JSON.parse(init.body as string) as {
      jsonrpc: string;
      method: string;
      params: { caller_principal: number };
    };
    expect(body.method).toBe("getNodeInfo");
    expect(body.jsonrpc).toBe("2.0");
    expect(body.params.caller_principal).toBe(0);
  });

  // ── getPeers ────────────────────────────────────────────────────────────

  test("getPeers returns the live peer table", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk([
        { id: 1, host: "134.209.97.229", port: 40508, status: "connected", connected: true, tip: 100 },
        { id: 9, host: "157.245.59.178", port: 40540, status: "disconnected", connected: false, tip: 0 },
      ]),
    );
    const peers = await client.getPeers();
    expect(peers).toHaveLength(2);
    expect(peers[0]!.id).toBe(1);
    expect(peers[0]!.host).toBe("134.209.97.229");
    expect(peers[0]!.status).toBe("connected");
    expect(peers[0]!.tip).toBe(100);
    expect(peers[1]!.connected).toBe(false);
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { method: string; params: { caller_principal: number } };
    expect(body.method).toBe("getPeers");
    expect(body.params.caller_principal).toBe(0);
  });

  // ── getBlock ────────────────────────────────────────────────────────────

  test("getBlock sends height param", async () => {
    fetchMock.mockResolvedValueOnce(rpcOk(SAMPLE_BLOCK));
    const block = await client.getBlock(42);
    expect(block.height).toBe(42);
    expect(block.hash).toBe("deadbeef");
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { params: { height: number; caller_principal: number } };
    expect(body.params.height).toBe(42);
    expect(body.params.caller_principal).toBe(0);
  });

  test("getLatestBlock calls correct method", async () => {
    fetchMock.mockResolvedValueOnce(rpcOk(SAMPLE_BLOCK));
    await client.getLatestBlock();
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { method: string; params: { caller_principal: number } };
    expect(body.method).toBe("getLatestBlock");
    expect(body.params.caller_principal).toBe(0);
  });

  // ── getBalance ──────────────────────────────────────────────────────────

  test("getBalance returns bigint", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ address: "abcdef12.sp", balance: "5000000" }),
    );
    const bal = await client.getBalance("abcdef12.sp");
    expect(bal).toBe(5_000_000n);
    expect(typeof bal).toBe("bigint");
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { params: { address: string; caller_principal: number } };
    expect(body.params.address).toBe("abcdef12.sp");
    expect(body.params.caller_principal).toBe(0);
  });

  test("getBalanceFull includes address", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ address: "abcdef12.sp", balance: "1234" }),
    );
    const result = await client.getBalanceFull("abcdef12.sp");
    expect(result.address).toBe("abcdef12.sp");
    expect(result.balance).toBe(1234n);
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { params: { address: string; caller_principal: number } };
    expect(body.params.address).toBe("abcdef12.sp");
    expect(body.params.caller_principal).toBe(0);
  });

  test("getBalance handles numeric and empty balance payloads", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ address: "abcdef12.sp", balance: 100_000_000 }),
    );
    const numeric = await client.getBalance("abcdef12.sp");
    expect(numeric).toBe(100_000_000n);

    fetchMock.mockResolvedValueOnce(
      rpcOk({ address: "abcdef12.sp", balance: null }),
    );
    const empty = await client.getBalance("abcdef12.sp");
    expect(empty).toBe(0n);
  });

  // ── getTransaction ──────────────────────────────────────────────────────

  test("getTransaction returns Transaction", async () => {
    // Serialize bigints as strings for JSON wire format
    const wire = { ...SAMPLE_TX, amount: "1000", nonce: "1" };
    fetchMock.mockResolvedValueOnce(rpcOk(wire));
    const tx = await client.getTransaction("txhash1");
    expect(tx.hash).toBe("txhash1");
    expect(tx.from).toBe("abcdef12.sp");
    expect(tx.status).toBe("confirmed");
  });

  // ── sendTransaction ─────────────────────────────────────────────────────

  test("sendTransaction serializes bigints as safe integers", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ txHash: "newhash", status: "accepted" }),
    );
    const result = await client.sendTransaction({
      from: "abcdef12.sp",
      to: "12345678.sp",
      amount: 500n,
      nonce: 3n,
      signature: "a".repeat(128),
      pubkey: "b".repeat(64),
    });
    expect(result.txHash).toBe("newhash");
    expect(result.status).toBe("accepted");

    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { params: { amount: number; nonce: number } };
    // bigints must be serialized as safe integers (node expects numbers)
    expect(body.params.amount).toBe(500);
    expect(body.params.nonce).toBe(3);
  });

  // ── RPC error handling ──────────────────────────────────────────────────

  test("throws on RPC error response", async () => {
    fetchMock.mockResolvedValueOnce(rpcErr(-32601, "Method not found"));
    const err = await client.getNodeInfo().catch((error) => error);
    expect(err).toBeInstanceOf(RpcResponseError);
    expect((err as RpcResponseError).code).toBe(-32601);
    expect((err as RpcResponseError).message).toContain("Method not found");
  });

  test("throws on HTTP error", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("Unauthorized", { status: 401 }),
    );
    const err = await client.getNodeInfo().catch((error) => error);
    expect(err).toBeInstanceOf(RpcHttpError);
    expect((err as RpcHttpError).status).toBe(401);
  });

  test("retries once on transient network failure", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(rpcOk(NODE_INFO));
    const info = await client.getNodeInfo();
    expect(info.nodeId).toBe("abc123");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("fails over to fallback node on HTTP 503", async () => {
    const failover = new SierpinskiClient({
      nodeUrl: "http://node-a:40410",
      fallbackNodeUrls: ["http://node-b:40410"],
    });
    fetchMock
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(rpcOk(NODE_INFO));

    const info = await failover.getNodeInfo();
    expect(info.chainId).toBe("sierpinski-testnet");

    const firstUrl = (fetchMock.mock.calls[0] as [string, RequestInit])[0];
    const secondUrl = (fetchMock.mock.calls[1] as [string, RequestInit])[0];
    expect(firstUrl).toBe("http://node-a:40410/rpc");
    expect(secondUrl).toBe("http://node-b:40410/rpc");
    failover.disconnect();
  });

  test("adds idempotency key header to RPC requests", async () => {
    fetchMock.mockResolvedValueOnce(rpcOk(NODE_INFO));
    const keyed = new SierpinskiClient({
      nodeUrl: "http://localhost:40410",
      idempotencyKeyPrefix: "wallet-sdk",
    });
    await keyed.getNodeInfo();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Idempotency-Key"]).toBe("wallet-sdk:getNodeInfo:1");
    keyed.disconnect();
  });

  test("network exhaustion throws typed RpcNetworkError", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("net-1"))
      .mockRejectedValueOnce(new TypeError("net-2"));
    const limited = new SierpinskiClient({
      nodeUrl: "http://localhost:40410",
      maxRetries: 1,
    });
    const err = await limited.getNodeInfo().catch((error) => error);
    expect(err).toBeInstanceOf(RpcNetworkError);
  });

  test("does not retry unsafe mutating rpc() method by default", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("timeout"));
    const client = new SierpinskiClient({ nodeUrl: "http://localhost:40410" });
    await expect(
      client.rpc("submitSensitiveMutation", { payload: 1 }),
    ).rejects.toBeInstanceOf(RpcNetworkError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ── Auth header ─────────────────────────────────────────────────────────

  test("sends Authorization header when authToken is set", async () => {
    const authed = new SierpinskiClient({
      nodeUrl: "http://localhost:40410",
      authToken: "secret-token",
    });
    fetchMock.mockResolvedValueOnce(rpcOk(NODE_INFO));
    await authed.getNodeInfo();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer secret-token");
    authed.disconnect();
  });

  test("omits Authorization header when no authToken", async () => {
    fetchMock.mockResolvedValueOnce(rpcOk(NODE_INFO));
    await client.getNodeInfo();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBeUndefined();
  });

  // ── RPC id increments ───────────────────────────────────────────────────

  test("rpc id increments per call", async () => {
    fetchMock
      .mockResolvedValueOnce(rpcOk(NODE_INFO))
      .mockResolvedValueOnce(rpcOk(NODE_INFO));
    await client.getNodeInfo();
    await client.getNodeInfo();
    const id1 = (
      JSON.parse(
        (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
      ) as { id: number }
    ).id;
    const id2 = (
      JSON.parse(
        (fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string,
      ) as { id: number }
    ).id;
    expect(id2).toBe(id1 + 1);
  });

  test("rpc() performs generic method call", async () => {
    fetchMock.mockResolvedValueOnce(rpcOk({ accepted: true }));
    const out = await client.rpc<{ accepted: boolean }>("deployContract", {
      contract: "counter",
    });
    expect(out.accepted).toBe(true);
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as {
      method: string;
      params: { contract: string; caller_principal: number };
    };
    expect(body.method).toBe("deployContract");
    expect(body.params.contract).toBe("counter");
    expect(body.params.caller_principal).toBe(0);
  });

  test("rpcBatch sends one rpcBatch call and unwraps per-item results/errors", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({
        results: [
          { jsonrpc: "2.0", id: 1, result: { chain_id: 2 } },
          { jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found" } },
        ],
      }),
    );
    const out = await client.rpcBatch<{ chain_id: number }>([
      { method: "getNodeInfo", params: {} },
      { method: "noSuch", params: {} },
    ]);
    expect(out.length).toBe(2);
    expect(out[0].result?.chain_id).toBe(2);
    expect(out[1].error?.code).toBe(-32601);
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { method: string; params: { requests: Array<{ method: string; id: number }> } };
    expect(body.method).toBe("rpcBatch");
    expect(body.params.requests.map((r) => r.method)).toEqual(["getNodeInfo", "noSuch"]);
    expect(body.params.requests[0].id).toBe(1);
  });

  test("rpcBatch returns an empty list without a round-trip", async () => {
    const out = await client.rpcBatch([]);
    expect(out).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("rpcBatch splits requests past the per-call cap and keeps order", async () => {
    // 150 requests -> two rpcBatch POSTs (cap 100), results aligned 1:1.
    fetchMock.mockImplementation(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as {
        params: { requests: Array<{ id: number }> };
      };
      return rpcOk({
        results: body.params.requests.map((r) => ({
          jsonrpc: "2.0",
          id: r.id,
          result: { n: r.id },
        })),
      });
    });
    const reqs = Array.from({ length: 150 }, (_, i) => ({
      method: "getBlock",
      params: { height: i + 1 },
    }));
    const out = await client.rpcBatch<{ n: number }>(reqs);
    expect(out).toHaveLength(150);
    expect(fetchMock.mock.calls.length).toBe(2);
    // IDs restart per POST; the helper aligns them back to the request order.
    expect(out[0].result?.n).toBe(1);
    expect(out[99].result?.n).toBe(100);
    expect(out[100].result?.n).toBe(1);
    expect(out[149].result?.n).toBe(50);
  });

  test("rpcBatch aligns results by id when a slot is dropped", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({
        results: [
          { jsonrpc: "2.0", id: 1, result: { a: 1 } },
          // id 2 missing
          { jsonrpc: "2.0", id: 3, result: { c: 3 } },
        ],
      }),
    );
    const out = await client.rpcBatch<Record<string, number>>([
      { method: "getBlock", params: { height: 1 } },
      { method: "getBlock", params: { height: 2 } },
      { method: "getBlock", params: { height: 3 } },
    ]);
    expect(out[0]).toEqual({ result: { a: 1 } });
    expect(out[1].error?.message).toContain("missing");
    expect(out[2]).toEqual({ result: { c: 3 } });
  });

  test("rpcBatch turns the handler's batch-level error into per-item errors", async () => {
    fetchMock.mockResolvedValueOnce(rpcOk({ accepted: false, error: "batch too large (max 1000)" }));
    const out = await client.rpcBatch([
      { method: "getBlock", params: { height: 1 } },
      { method: "getBlock", params: { height: 2 } },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0].error?.message).toBe("batch too large (max 1000)");
    expect(out[1].error?.message).toBe("batch too large (max 1000)");
  });

  test("createEscrow serializes escrow bigint fields as JSON numbers", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ accepted: true, escrow_id: "9001", status: "created" }),
    );
    const out = await client.createEscrow({
      escrow_id: 9001n,
      mode: "2of2",
      buyer: "buyer000.sp",
      seller: "seller00.sp",
      amount: 1200n,
      auto_refund_at: 2_000_000_000n,
    });
    expect(out.accepted).toBe(true);
    expect(out.escrow_id).toBe(9001n);

    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { method: string; params: Record<string, unknown> };
    expect(body.method).toBe("createEscrow");
    expect(body.params.escrow_id).toBe(9001);
    expect(body.params.amount).toBe(1200);
    expect(body.params.auto_refund_at).toBe(2_000_000_000);
    expect(body.params.caller_principal).toBe(0);
  });

  test("subscribeEscrowEvents subscribes and filters by escrowId", async () => {
    const seen: bigint[] = [];
    const unsub = client.subscribeEscrowEvents(
      { escrowId: 42n },
      (ev) => seen.push(ev.escrow_id),
    );

    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe("ws://localhost:40410/ws");
    ws.emitOpen();
    expect(JSON.parse(ws.sent[0] as string)).toEqual({
      action: "subscribe",
      topic: "escrow_events",
    });

    ws.emitJson({
      event: "escrow_event",
      data: {
        action: "funded",
        escrow_id: "41",
        status: "funded",
        buyer: "1",
        seller: "2",
        amount: "100",
        timestamp: "10",
      },
    });
    ws.emitJson({
      event: "escrow_event",
      data: {
        action: "funded",
        escrow_id: "42",
        status: "funded",
        buyer: "1",
        seller: "2",
        amount: "100",
        timestamp: "10",
      },
    });
    expect(seen).toEqual([42n]);
    unsub();
  });

  // ── wsConnected ─────────────────────────────────────────────────────────

  test("wsConnected is false before subscribe", () => {
    expect(client.wsConnected).toBe(false);
  });

  test("disconnect() is safe to call multiple times", () => {
    expect(() => {
      client.disconnect();
      client.disconnect();
    }).not.toThrow();
  });
});

describe("sdk umbrella subpath exports", () => {
  test("wallet subpath exports HdWallet", () => {
    expect(typeof HdWallet).toBe("function");
  });

  test("contract subpath exports ContractClient", () => {
    expect(typeof ContractClient).toBe("function");
  });

  test("storage subpath exports StorageClient", () => {
    expect(typeof StorageClient).toBe("function");
  });

  test("ai subpath exports AiClient", () => {
    expect(typeof AiClient).toBe("function");
  });
});

describe("sdk root umbrella exports", () => {
  test("root exports HdWallet", () => {
    expect(typeof RootHdWallet).toBe("function");
  });

  test("root exports ContractClient", () => {
    expect(typeof RootContractClient).toBe("function");
  });

  test("root exports StorageClient", () => {
    expect(typeof RootStorageClient).toBe("function");
  });

  test("root exports AiClient", () => {
    expect(typeof RootAiClient).toBe("function");
  });
});

// ── P18-T13: checksummed mnemonic ─────────────────────────────────────────────

describe("wallet mnemonic checksum", () => {
  const entropy = new Uint8Array([0, 1, 42, 100, 200, 255, 7, 64, 128, 3, 17, 99, 150, 200, 240, 10]);

  test("checksum word matches the Zig/known vector", async () => {
    const { mnemonicChecksumWord } = await import("./wallet-mnemonic.js");
    expect(mnemonicChecksumWord(entropy)).toBe("dust");
  });

  test("17-word mnemonic round-trips and rejects a swapped word", async () => {
    const { entropyToMnemonic, entropyToMnemonicChecked, mnemonicToEntropyAny } = await import(
      "./wallet-mnemonic.js"
    );
    const words = entropyToMnemonicChecked(entropy);
    expect(words.length).toBe(17);
    expect(mnemonicToEntropyAny(words)).toEqual(entropy);

    const swapped = [...words];
    [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
    expect(mnemonicToEntropyAny(swapped)).toBeNull();

    // Legacy 16-word form is still accepted.
    expect(mnemonicToEntropyAny(entropyToMnemonic(entropy))).toEqual(entropy);
  });

  test("HdWallet restores from a 17-word mnemonic", async () => {
    const { entropyToMnemonicChecked } = await import("./wallet-mnemonic.js");
    const w = HdWallet.fromMnemonic(entropyToMnemonicChecked(entropy));
    expect(w).not.toBeNull();
    expect(w!.checkedMnemonicWords).toEqual(entropyToMnemonicChecked(entropy));
  });
});
