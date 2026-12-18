import { describe, test, expect, mock, beforeEach, afterEach } from "bun:test";
import {
  AppStateClient,
  createSessionStatement,
  newOpId,
  submitWithRetry,
} from "./app-state.js";
import {
  APP_KEY_LEN,
  GRANT_ENVELOPE_LEN,
  appGrantCommitment,
  appGrantCommitmentHex,
  bytesToHex,
  hexToBytes,
  openAppGrant,
  sealAppGrant,
} from "./app-grant.js";
import { generateKemKeyPair } from "./kem-wrap.js";

function rpcOk<T>(result: T): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function lastBody(fetchMock: ReturnType<typeof mock>): Record<string, unknown> {
  const calls = fetchMock.mock.calls;
  const [, init] = calls[calls.length - 1] as [string, RequestInit];
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

const ADDRESS = "2zDGnzwBeJdccJDQyRfPRZ.sp";
const MEMBER = "8B7AaEZ6Dv9gSjRzGdtgBCBbJ9j7CnnHH5XKcsf7B5gD.sp";

describe("app grant envelopes", () => {
  test("seal/open round-trips the key and its binding", async () => {
    const kp = generateKemKeyPair(new Uint8Array(64).fill(11));
    const appKey = new Uint8Array(APP_KEY_LEN).map((_, i) => i);
    const env = await sealAppGrant(appKey, kp.publicKey, {
      namespaceId: 4242n,
      member: 7n,
      keyVersion: 3,
    });
    expect(env.length).toBe(GRANT_ENVELOPE_LEN);

    const opened = await openAppGrant(kp.secretKey, env);
    expect(bytesToHex(opened.appKey)).toBe(bytesToHex(appKey));
    expect(opened.namespaceId).toBe(4242n);
    expect(opened.member).toBe(7n);
    expect(opened.keyVersion).toBe(3);
  });

  test("the wrong member cannot open the envelope", async () => {
    const kp = generateKemKeyPair(new Uint8Array(64).fill(12));
    const other = generateKemKeyPair(new Uint8Array(64).fill(13));
    const env = await sealAppGrant(new Uint8Array(APP_KEY_LEN).fill(1), kp.publicKey, {
      namespaceId: 1n,
      member: 2n,
      keyVersion: 1,
    });
    await expect(openAppGrant(other.secretKey, env)).rejects.toBeDefined();
  });

  test("commitment is 32 bytes and changes with the binding", async () => {
    const kp = generateKemKeyPair(new Uint8Array(64).fill(14));
    const appKey = new Uint8Array(APP_KEY_LEN).fill(2);
    const a = await sealAppGrant(appKey, kp.publicKey, { namespaceId: 1n, member: 2n, keyVersion: 1 });
    const b = await sealAppGrant(appKey, kp.publicKey, { namespaceId: 1n, member: 2n, keyVersion: 2 });
    expect(appGrantCommitment(a).length).toBe(32);
    expect(appGrantCommitmentHex(a)).toHaveLength(64);
    expect(appGrantCommitmentHex(a)).not.toBe(appGrantCommitmentHex(b));
  });
});

describe("AppStateClient", () => {
  let client: AppStateClient;
  let fetchMock: ReturnType<typeof mock>;

  beforeEach(() => {
    client = new AppStateClient({ nodeUrl: "http://localhost:40410" });
    fetchMock = mock(global.fetch);
    global.fetch = fetchMock as unknown as typeof global.fetch;
  });

  afterEach(() => {
    global.fetch = fetch;
  });

  test("createSessionStatement matches the node preimage", () => {
    expect(createSessionStatement(42, ADDRESS, 1_700_000_000_000, 7)).toBe(
      `spc-caller-session-v1|42|${ADDRESS}|1700000000000|7`,
    );
    expect(createSessionStatement(42n, ADDRESS, 5n, 6n)).toBe(
      `spc-caller-session-v1|42|${ADDRESS}|5|6`,
    );
  });

  test("createApp sends appCreate and parses the namespace id", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ status: "ok", namespace_id: 12345, app_id: "notes", schema_version: 1, height: 9 }),
    );
    const res = await client.createApp({ appId: "notes", address: ADDRESS });
    const body = lastBody(fetchMock);
    expect(body.method).toBe("appCreate");
    expect((body.params as Record<string, unknown>).app_id).toBe("notes");
    expect(res.namespaceId).toBe(12345n);
    expect(res.height).toBe(9);
  });

  test("get decodes the hex value", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ namespace_id: 1, key: "note", value: "68656c6c6f", encoding: "hex" }),
    );
    const entry = await client.get({ namespaceId: 1n, key: "note", address: ADDRESS });
    expect(new TextDecoder().decode(entry.value)).toBe("hello");
    const body = lastBody(fetchMock);
    expect(body.method).toBe("appGet");
    expect((body.params as Record<string, unknown>).namespace_id).toBe("1");
  });

  test("list passes the session and decodes each item", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({
        namespace_id: 1,
        total: 1,
        items: [{ key: "note:1", value: "6869", encoding: "hex" }],
      }),
    );
    const res = await client.list({
      namespaceId: 1n,
      address: ADDRESS,
      prefix: "note:",
      session: {
        pubkeyHex: "aa".repeat(32),
        signatureHex: "bb".repeat(64),
        expiryMs: 1_800_000_000_000,
        nonce: 3,
      },
    });
    expect(res.total).toBe(1);
    expect(new TextDecoder().decode(res.items[0]!.value)).toBe("hi");
    const params = lastBody(fetchMock).params as Record<string, unknown>;
    expect(params.prefix).toBe("note:");
    expect(params.caller_session_nonce).toBe("3");
    expect(params.caller_session_expiry).toBe("1800000000000");
  });

  test("list forwards include_reserved and decodes key_hex", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({
        namespace_id: 1,
        total: 2,
        items: [
          { key: "note:1", value: "6869", encoding: "hex" },
          { key_hex: "006b76", value: "0001", encoding: "hex" },
        ],
      }),
    );
    const res = await client.list({ namespaceId: 1n, address: ADDRESS, includeReserved: true });
    const params = lastBody(fetchMock).params as Record<string, unknown>;
    expect(params.include_reserved).toBe(true);
    expect(res.items[0]!.keyEncoding).toBe("utf8");
    expect(bytesToHex(res.items[0]!.keyBytes)).toBe(bytesToHex(new TextEncoder().encode("note:1")));
    expect(res.items[1]!.keyEncoding).toBe("hex");
    expect(res.items[1]!.key).toBe("006b76");
    expect(bytesToHex(res.items[1]!.keyBytes)).toBe("006b76");
  });

  test("put sends utf8 values and reuses an op id", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ status: "ok", namespace_id: 1, key: "k", op_id: "00".repeat(16), chunks: 1, bytes: 2, height: 4 }),
    );
    const opId = new Uint8Array(16).fill(0x5a);
    const res = await client.put({
      namespaceId: 1n,
      key: "k",
      address: ADDRESS,
      value: "hi",
      opId,
    });
    const params = lastBody(fetchMock).params as Record<string, unknown>;
    expect(params.value).toBe("hi");
    expect(params.encoding).toBe("utf8");
    expect(params.op_id).toBe("5a".repeat(16));
    expect(res.chunks).toBe(1);
  });

  test("grant forwards the sealed commitment and key version", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ status: "ok", namespace_id: 1, member: MEMBER, role: "writer", key_version: 3, height: 5 }),
    );
    await client.grant({
      namespaceId: 1n,
      address: ADDRESS,
      member: MEMBER,
      role: "writer",
      keyVersion: 3,
      commitment: "cc".repeat(32),
    });
    const params = lastBody(fetchMock).params as Record<string, unknown>;
    expect(params.method).toBeUndefined();
    expect(params.role).toBe("writer");
    expect(params.key_version).toBe(3);
    expect(params.commitment).toBe("cc".repeat(32));
  });

  test("root parses the committed key version", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ namespace_id: 1, root: "ab".repeat(32), key_version: 4 }),
    );
    const res = await client.root(1n);
    expect(res.rootHex).toBe("ab".repeat(32));
    expect(res.keyVersion).toBe(4);
  });

  test("prepare returns one preimage per emitted op", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({
        op: "appPut",
        principal: "18010581237294075282",
        count: 2,
        ops: [
          {
            index: 0,
            op_type: 16,
            op_hash: "aa".repeat(32),
            nonce: 7,
            preimage: `spc-state-op-v1|0|16|${"aa".repeat(32)}|18010581237294075282|7`,
          },
          {
            index: 1,
            op_type: 16,
            op_hash: "bb".repeat(32),
            nonce: 8,
            preimage: `spc-state-op-v1|0|16|${"bb".repeat(32)}|18010581237294075282|8`,
          },
        ],
      }),
    );
    const prepared = await client.prepare({
      op: "appPut",
      namespaceId: 9n,
      key: "blob",
      address: ADDRESS,
      value: new Uint8Array(300).fill(0x42),
      nonce: 7,
    });
    const body = lastBody(fetchMock);
    expect(body.method).toBe("appPrepare");
    const params = body.params as Record<string, unknown>;
    expect(params.op).toBe("appPut");
    expect(params.namespace_id).toBe("9");
    expect(params.value).toBe("42".repeat(300));
    expect(params.encoding).toBe("hex");
    expect(params.nonce).toBe("7");
    expect(prepared.count).toBe(2);
    expect(prepared.principal).toBe(18010581237294075282n);
    expect(prepared.ops[1]).toMatchObject({ index: 1, opType: 16, nonce: 8n });
  });

  test("prepare for appCreate sends the app id the server hashes", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ op: "appCreate", principal: 1, count: 1, ops: [] }),
    );
    await client.prepare({ op: "appCreate", appId: "notes", address: ADDRESS, nonce: 1 });
    const params = lastBody(fetchMock).params as Record<string, unknown>;
    expect(params.app_id).toBe("notes");
    expect(params.schema_version).toBe(1);
    expect(params.nonce).toBe("1");
  });

  test("put forwards signed proofs with sig_version", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ status: "ok", namespace_id: 1, key: "k", op_id: "00".repeat(16), chunks: 1, bytes: 2, height: 4 }),
    );
    await client.put({
      namespaceId: 1n,
      key: "k",
      address: ADDRESS,
      value: "hi",
      proofs: [{ pubkey: "aa".repeat(32), signature: "bb".repeat(64), nonce: 7n, sigVersion: 1 }],
    });
    const params = lastBody(fetchMock).params as Record<string, unknown>;
    const proofs = params.proofs as Record<string, unknown>[];
    expect(proofs).toHaveLength(1);
    expect(proofs[0]!.pubkey).toBe("aa".repeat(32));
    expect(proofs[0]!.signature).toBe("bb".repeat(64));
    expect(proofs[0]!.nonce).toBe("7");
    expect(proofs[0]!.sig_version).toBe(1);
  });

  test("freeze/unfreeze/retire send the flag ops and parse the response", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ status: "ok", namespace_id: 42, frozen: true, height: 10 }),
    );
    const frozen = await client.freeze({ namespaceId: 42n, address: ADDRESS });
    let body = lastBody(fetchMock);
    expect(body.method).toBe("appFreeze");
    expect((body.params as Record<string, unknown>).namespace_id).toBe("42");
    expect(frozen.frozen).toBe(true);
    expect(frozen.namespaceId).toBe(42n);
    expect(frozen.height).toBe(10);

    fetchMock.mockResolvedValueOnce(
      rpcOk({ status: "ok", namespace_id: 42, frozen: false, height: 11 }),
    );
    const thawed = await client.unfreeze({ namespaceId: 42n, address: ADDRESS });
    body = lastBody(fetchMock);
    expect(body.method).toBe("appUnfreeze");
    expect(thawed.frozen).toBe(false);

    fetchMock.mockResolvedValueOnce(
      rpcOk({ status: "ok", namespace_id: 42, retired: true, height: 12 }),
    );
    const retired = await client.retire({ namespaceId: 42n, address: ADDRESS });
    body = lastBody(fetchMock);
    expect(body.method).toBe("appRetire");
    expect(retired.retired).toBe(true);
  });

  test("prepare for appFreeze sends the flag params", async () => {
    fetchMock.mockResolvedValueOnce(
      rpcOk({ op: "appFreeze", principal: 1, count: 1, ops: [] }),
    );
    await client.prepare({ op: "appFreeze", namespaceId: 42n, address: ADDRESS, nonce: 9 });
    const params = lastBody(fetchMock).params as Record<string, unknown>;
    expect(params.op).toBe("appFreeze");
    expect(params.namespace_id).toBe("42");
    expect(params.nonce).toBe("9");
  });
});

describe("retrying an app op", () => {
  test("newOpId is 16 bytes and submitWithRetry reuses the same closure", async () => {
    const opId = newOpId();
    expect(opId.length).toBe(16);

    let calls = 0;
    const seen: string[] = [];
    const result = await submitWithRetry(
      async () => {
        calls += 1;
        seen.push(bytesToHex(opId));
        if (calls < 3) throw new Error("transient");
        return "ok";
      },
      3,
      0,
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(new Set(seen).size).toBe(1);
    expect(hexToBytes(seen[0]!)).toHaveLength(16);
  });
});
