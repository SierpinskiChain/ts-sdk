import { describe, expect, test } from "bun:test";
import {
  assertClientBinding,
  computeBindingHash,
  contractCallEnvelope,
  envelopePreimage,
  transferEnvelope,
  treasuryExecEnvelope,
  withBinding,
} from "./mpc-envelope.js";
import { mpcThresholdPreimage } from "./domain.js";
import { toHex } from "./wallet-transaction.js";
import { MpcClient } from "./mpc-client.js";
import {
  MpcError,
  MPC_ERROR_CODES,
  asMpcError,
  normalizeMpcErrorCode,
  type SignRequestEnvelope,
} from "./mpc-types.js";
import {
  createBackupSet,
  decodeBackupSet,
  encodeBackupSet,
  exportShareBackup,
  importShareBackup,
  rotateBackupMnemonic,
  verifyBackupSet,
  verifyShareBackup,
  type ShareBackup,
} from "./mpc-backup.js";
import {
  createMpcSigner,
  MpcSigner,
  UnavailableDeviceBackend,
  sealClientShare,
  type FrostDeviceBackend,
} from "./wallet-frost.js";
import {
  decodeSealedShare,
  derivePasscodeKey,
  encodeSealedShare,
  isWebAuthnAvailable,
  unwrapClientShare,
} from "./mpc-webauthn.js";
import { bytesToBase64, own, randomBytes } from "./mpc-bytes.js";
import { entropyToMnemonic } from "./wallet-mnemonic.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

// pubkey[i] = i  →  v2 address (published KAT).
const GROUP_PUBKEY_HEX =
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const GROUP_ACCOUNT = "6twJ7NGdpFm73sgy4jbmtp.sp";
const MNEMONIC = entropyToMnemonic(new Uint8Array(16).fill(7)).join(" ");
const OTHER_MNEMONIC = entropyToMnemonic(new Uint8Array(16).fill(9)).join(" ");

const TRANSFER_KAT =
  "5350432f76320101000000000000000f395a4a7133486278537661482e737019474c77667661487242347547524b5a776677327a746a2e7370e8030000000000000700000000000000";
const TREASURY_KAT =
  "5350432f76320301000000000000002a00000000000000090000000000000001050068656c6c6f";

function signingFetch(overrides: Record<string, unknown> = {}) {
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> =
    [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const request = body.request as SignRequestEnvelope;
    calls.push({
      url,
      body,
      headers: (init.headers ?? {}) as Record<string, string>,
    });
    return new Response(
      JSON.stringify({
        request_id: request.request_id,
        account: request.account,
        tx_hash: computeBindingHash(request),
        signature: bytesToBase64(new Uint8Array(64)),
        session_id: "sess-test",
        auto_approved: true,
        requested_at_ms: 1,
        completed_at_ms: 2,
        ...overrides,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function clientWith(fetchImpl: typeof fetch, now = () => 1_700_000_000_000): MpcClient {
  return new MpcClient({
    coordinatorUrl: "https://mpc.test",
    authToken: "bank-token",
    fetchImpl,
    now,
  });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof MpcError) return err.code;
    throw err;
  }
  throw new Error("expected rejection");
}

// ── Errors ───────────────────────────────────────────────────────────────────

describe("mpc-types: error vocabulary", () => {
  test("mirrors the coordinator's codes and HTTP statuses", () => {
    expect(MPC_ERROR_CODES).toContain("POLICY_DENIED");
    expect(MPC_ERROR_CODES).toContain("BACKEND_UNAVAILABLE");
    expect(new MpcError("POLICY_DENIED", "no").status).toBe(403);
    expect(new MpcError("ROUND_TIMEOUT", "slow").status).toBe(504);
  });

  test("unknown server codes normalise to INTERNAL", () => {
    expect(normalizeMpcErrorCode("NOT_A_REAL_CODE")).toBe("INTERNAL");
    expect(normalizeMpcErrorCode("REQUEST_REPLAY")).toBe("REQUEST_REPLAY");
    expect(asMpcError(new Error("boom")).code).toBe("INTERNAL");
  });
});

// ── Envelope binding (KATs) ──────────────────────────────────────────────────

describe("mpc-envelope: binding matches the chain and service", () => {
  test("transfer preimage equals the pinned vector", () => {
    const env = transferEnvelope("9ZJq3HbxSvaH.sp", "GLwfvaHrB4uGRKZwfw2ztj.sp", 1000n, 7n, {
      chainId: 1n,
      policyId: "p",
      requestId: "req-1",
    });
    expect(toHex(envelopePreimage(env))).toBe(TRANSFER_KAT);
    expect(env.binding.tx_hash).toBe(computeBindingHash(env));
    expect(env.binding.tx_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("treasury preimage equals the pinned mpcThreshold vector", () => {
    const env = treasuryExecEnvelope(
      GROUP_ACCOUNT,
      42n,
      9n,
      1,
      Buffer.from("hello").toString("hex"),
      { chainId: 1n, policyId: "p" },
    );
    expect(toHex(envelopePreimage(env))).toBe(TREASURY_KAT);
  });

  test("contract_call signs the chain-bound bytes the node verifies", () => {
    const env = contractCallEnvelope(
      GROUP_ACCOUNT,
      "GLwfvaHrB4uGRKZwfw2ztj.sp",
      "transfer",
      "a=1",
      100n,
      1_700_000_000_000,
      7n,
      { chainId: 1n, policyId: "p" },
    );
    expect(new TextDecoder().decode(envelopePreimage(env))).toBe(
      "spc-contract-call-v1|1|GLwfvaHrB4uGRKZwfw2ztj.sp|transfer|a=1|1700000000000|7",
    );
  });

  test("tampering the payload breaks the client-side binding", () => {
    const env = transferEnvelope(GROUP_ACCOUNT, "GLwfvaHrB4uGRKZwfw2ztj.sp", 1000n, 7n, {
      policyId: "p",
    });
    (env.payload as { amount: string }).amount = "999999";
    expect(() => assertClientBinding(env)).toThrow();
    // Re-binding picks up the tampered payload; the server would still reject
    // it against the user's intent, but the hash is now self-consistent.
    withBinding(env);
    expect(() => assertClientBinding(env)).not.toThrow();
  });

  test("mpcThresholdPreimage is exported for treasury callers", () => {
    expect(toHex(mpcThresholdPreimage(1n, 42n, 9n, 1, new TextEncoder().encode("hello")))).toBe(
      TREASURY_KAT,
    );
  });
});

// ── Client transport ─────────────────────────────────────────────────────────

describe("mpc-client: session + transport", () => {
  test("opens an in-memory session and attaches its claim to requests", async () => {
    const { fetchImpl, calls } = signingFetch();
    const client = clientWith(fetchImpl);
    const session = client.openSession({ autoApprove: true, stepUp: "none" });
    expect(session.token.length).toBeGreaterThan(20);

    const env = transferEnvelope(GROUP_ACCOUNT, "GLwfvaHrB4uGRKZwfw2ztj.sp", 1000n, 7n, {
      policyId: "p",
      requestId: "req-session",
    });
    const result = await client.sign(env, { dappOrigin: "https://bank.example", role: 2 });

    expect(result.account).toBe(GROUP_ACCOUNT);
    const sent = calls[0]!.body.request as SignRequestEnvelope;
    expect(sent.session?.session_token).toBe(session.token);
    expect(sent.session?.auto_approve).toBe(true);
    expect(calls[0]!.headers["idempotency-key"]).toBe("req-session");
    expect(calls[0]!.headers.authorization).toBe("Bearer bank-token");
  });

  test("closeSession drops the token", () => {
    const client = clientWith(signingFetch().fetchImpl);
    client.openSession();
    expect(client.session).not.toBeNull();
    client.closeSession();
    expect(client.session).toBeNull();
  });

  test("maps coordinator error responses to typed codes", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({ error: { code: "POLICY_DENIED", message: "amount over cap" } }),
        { status: 403, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    const client = clientWith(fetchImpl);
    const env = transferEnvelope(GROUP_ACCOUNT, "GLwfvaHrB4uGRKZwfw2ztj.sp", 1n, 1n, {
      policyId: "p",
    });
    expect(await codeOf(client.sign(env, { dappOrigin: "https://bank.example" }))).toBe(
      "POLICY_DENIED",
    );
  });

  test("401 without a code is UNAUTHORIZED; network failure is UPSTREAM_UNAVAILABLE", async () => {
    const unauth = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const env = transferEnvelope(GROUP_ACCOUNT, "GLwfvaHrB4uGRKZwfw2ztj.sp", 1n, 1n, {
      policyId: "p",
    });
    expect(await codeOf(clientWith(unauth).sign(env, { dappOrigin: "x" }))).toBe("UNAUTHORIZED");

    const broken = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    expect(await codeOf(clientWith(broken).sign(env, { dappOrigin: "x" }))).toBe(
      "UPSTREAM_UNAVAILABLE",
    );
  });

  test("rejects a signature for a different binding", async () => {
    const { fetchImpl } = signingFetch({ tx_hash: "00".repeat(32) });
    const client = clientWith(fetchImpl);
    const env = transferEnvelope(GROUP_ACCOUNT, "GLwfvaHrB4uGRKZwfw2ztj.sp", 1n, 1n, {
      policyId: "p",
    });
    expect(await codeOf(client.sign(env, { dappOrigin: "x" }))).toBe("BINDING_MISMATCH");
  });

  test("rejects a malformed signature length", async () => {
    const { fetchImpl } = signingFetch({ signature: bytesToBase64(new Uint8Array(32)) });
    const client = clientWith(fetchImpl);
    const env = transferEnvelope(GROUP_ACCOUNT, "GLwfvaHrB4uGRKZwfw2ztj.sp", 1n, 1n, {
      policyId: "p",
    });
    expect(await codeOf(client.sign(env, { dappOrigin: "x" }))).toBe("SIGNATURE_INVALID");
  });
});

// ── Backup round-trip ────────────────────────────────────────────────────────

describe("mpc-backup: mnemonic seals the client share", () => {
  const meta = {
    account: GROUP_ACCOUNT,
    groupPubkeyHex: GROUP_PUBKEY_HEX,
    policyId: "group:42",
  };
  const share = new Uint8Array(32).fill(0x42);

  test("export → import round-trips and is deterministic for the same mnemonic+salt", async () => {
    const backup = await exportShareBackup(share, MNEMONIC, meta, 123);
    expect(backup.account).toBe(GROUP_ACCOUNT);
    const restored = await importShareBackup(backup, MNEMONIC);
    expect(Array.from(restored)).toEqual(Array.from(share));
    expect(await verifyShareBackup(backup, MNEMONIC)).toBe(true);
  });

  test("a different mnemonic cannot open the backup", async () => {
    const backup = await exportShareBackup(share, MNEMONIC, meta);
    expect(await verifyShareBackup(backup, OTHER_MNEMONIC)).toBe(false);
    expect(await codeOf(importShareBackup(backup, OTHER_MNEMONIC))).toBe("UNAUTHORIZED");
  });

  test("the AAD binds the backup to its account (no transplant)", async () => {
    const backup = await exportShareBackup(share, MNEMONIC, meta);
    const moved: ShareBackup = { ...backup, account: "GLwfvaHrB4uGRKZwfw2ztj.sp" };
    expect(await codeOf(importShareBackup(moved, MNEMONIC))).toBe("UNAUTHORIZED");
  });

  test("rotation re-seals under a new mnemonic without changing the share", async () => {
    const before = await exportShareBackup(share, MNEMONIC, meta);
    const after = await rotateBackupMnemonic(before, MNEMONIC, OTHER_MNEMONIC);
    expect(after.account).toBe(before.account);
    expect(after.group_pubkey).toBe(before.group_pubkey);
    expect(await verifyShareBackup(after, OTHER_MNEMONIC)).toBe(true);
    expect(await verifyShareBackup(after, MNEMONIC)).toBe(false);
    expect(Array.from(await importShareBackup(after, OTHER_MNEMONIC))).toEqual(Array.from(share));
  });

  test("a backup kit needs at least two independently salted copies", async () => {
    expect(await codeOf(createBackupSet(share, MNEMONIC, meta, 1))).toBe("INVALID_ENVELOPE");

    const kit = await createBackupSet(share, MNEMONIC, meta, 2, 99);
    expect(kit.backups).toHaveLength(2);
    expect(kit.backups[0]!.salt).not.toBe(kit.backups[1]!.salt);
    expect(await verifyBackupSet(kit, MNEMONIC)).toEqual({ ok: true, valid: 2, total: 2 });

    const tampered = { ...kit, backups: [kit.backups[0]!, { ...kit.backups[1]!, account: "other.sp" }] };
    expect(await verifyBackupSet(tampered, MNEMONIC)).toEqual({ ok: false, valid: 1, total: 2 });

    const roundTrip = decodeBackupSet(encodeBackupSet(kit));
    expect(roundTrip.backups).toHaveLength(2);
    expect(await verifyBackupSet(roundTrip, MNEMONIC)).toMatchObject({ ok: true });
  });
});

// ── Signer ───────────────────────────────────────────────────────────────────

describe("wallet-frost: MpcSigner", () => {
  test("rejects an account that is not the group key's address", () => {
    expect(
      () =>
        new MpcSigner({
          account: "GLwfvaHrB4uGRKZwfw2ztj.sp",
          groupPubkeyHex: GROUP_PUBKEY_HEX,
          policyId: "p",
          client: clientWith(signingFetch().fetchImpl),
        }),
    ).toThrow(/not the address/);
  });

  test("signTransaction returns a v2 SignedTx with the group pubkey", async () => {
    const { fetchImpl, calls } = signingFetch();
    const signer = createMpcSigner({
      account: GROUP_ACCOUNT,
      groupPubkeyHex: GROUP_PUBKEY_HEX,
      policyId: "p",
      client: clientWith(fetchImpl),
      chainId: 1n,
      dappOrigin: "https://bank.example",
    });
    const tx = await signer.signTransaction(
      GROUP_ACCOUNT,
      "GLwfvaHrB4uGRKZwfw2ztj.sp",
      1000n,
      7n,
    );
    expect(tx.from).toBe(GROUP_ACCOUNT);
    expect(tx.pubkey).toBe(GROUP_PUBKEY_HEX);
    expect(tx.signature).toBe("00".repeat(64));
    expect(tx.sig_version).toBe(2);
    const sent = calls[0]!.body.request as SignRequestEnvelope;
    expect(sent.kind).toBe("transfer");
    expect(sent.account).toBe(GROUP_ACCOUNT);
  });

  test("signContractCall signs the contract-call bytes", async () => {
    const { fetchImpl, calls } = signingFetch();
    const signer = createMpcSigner({
      account: GROUP_ACCOUNT,
      groupPubkeyHex: GROUP_PUBKEY_HEX,
      policyId: "p",
      client: clientWith(fetchImpl),
      now: () => 1_700_000_000_000,
    });
    const call = await signer.signContractCall(
      "GLwfvaHrB4uGRKZwfw2ztj.sp",
      "transfer",
      "a=1",
      7,
      2,
    );
    expect(call.caller_pubkey).toBe(GROUP_PUBKEY_HEX);
    expect(call.caller_ts_ms).toBe(1_700_000_000_000);
    expect(call.caller_signature).toBe("00".repeat(64));
    const sent = calls[0]!.body.request as SignRequestEnvelope;
    expect(sent.kind).toBe("contract_call");
    expect(new TextDecoder().decode(envelopePreimage(sent))).toContain(
      "spc-contract-call-v1|2|GLwfvaHrB4uGRKZwfw2ztj.sp|transfer|a=1|1700000000000|7",
    );
  });

  test("refuses to sign a transfer from a different address", async () => {
    const signer = createMpcSigner({
      account: GROUP_ACCOUNT,
      groupPubkeyHex: GROUP_PUBKEY_HEX,
      policyId: "p",
      client: clientWith(signingFetch().fetchImpl),
    });
    expect(
      await codeOf(
        signer.signTransaction("GLwfvaHrB4uGRKZwfw2ztj.sp", GROUP_ACCOUNT, 1n, 1n),
      ),
    ).toBe("BINDING_MISMATCH");
  });

  test("fails closed without an audited device FROST backend", async () => {
    const signer = createMpcSigner({
      account: GROUP_ACCOUNT,
      groupPubkeyHex: GROUP_PUBKEY_HEX,
      policyId: "p",
      client: clientWith(signingFetch().fetchImpl),
    });
    expect(await codeOf(signer.signMessage(new Uint8Array(4)))).toBe("BACKEND_UNAVAILABLE");
    expect(await codeOf(signer.signRound1(new Uint8Array(4)))).toBe("BACKEND_UNAVAILABLE");

    const unavailable = new UnavailableDeviceBackend();
    expect(await codeOf(unavailable.commit("s", new Uint8Array(4)))).toBe(
      "BACKEND_UNAVAILABLE",
    );
  });

  test("delegates round participation to a provided device backend", async () => {
    const device: FrostDeviceBackend = {
      kind: "test",
      async commit(_session, preimage) {
        return new Uint8Array([preimage.length]);
      },
      async sign(_session, preimage, commitments) {
        return new Uint8Array([preimage.length + commitments.length]);
      },
      async signMessage(message) {
        return new Uint8Array(64).fill(message.length);
      },
    };
    const signer = createMpcSigner({
      account: GROUP_ACCOUNT,
      groupPubkeyHex: GROUP_PUBKEY_HEX,
      policyId: "p",
      client: clientWith(signingFetch().fetchImpl),
      device,
    });
    expect(Array.from(await signer.signRound1(new Uint8Array([1, 2, 3])))).toEqual([3]);
    expect(Array.from(await signer.signRound2(new Uint8Array(2), [new Uint8Array([1])]))).toEqual([
      3,
    ]);
    const sig = await signer.signMessage(new Uint8Array(5));
    expect(sig.length).toBe(64);
    expect(sig[0]).toBe(5);
  });
});

// ── WebAuthn / sealed share ──────────────────────────────────────────────────

describe("mpc-webauthn: sealed client share", () => {
  const meta = {
    account: GROUP_ACCOUNT,
    groupPubkeyHex: GROUP_PUBKEY_HEX,
    policyId: "group:42",
  };

  test("feature detection does not throw outside a browser", () => {
    expect(typeof isWebAuthnAvailable()).toBe("boolean");
  });

  test("passcode wrap key seals and reopens the share, and the AAD is enforced", async () => {
    const salt = randomBytes(16);
    const key = await derivePasscodeKey("correct horse battery", salt, 1_000);
    const sealed = await sealClientShare(
      new Uint8Array([1, 2, 3, 4]),
      key,
      meta,
      randomBytes(32),
      randomBytes(16),
    );
    expect(Array.from(await unwrapClientShare(sealed, key))).toEqual([1, 2, 3, 4]);

    const transplanted = { ...sealed, account: "GLwfvaHrB4uGRKZwfw2ztj.sp" };
    expect(await codeOf(unwrapClientShare(transplanted, key))).toBe("UNAUTHORIZED");
  });

  test("sealed shares round-trip through JSON", async () => {
    const salt = randomBytes(16);
    const key = await derivePasscodeKey("another passphrase", salt, 1_000);
    const sealed = await sealClientShare(
      new Uint8Array([9]),
      key,
      meta,
      randomBytes(32),
      randomBytes(16),
    );
    const decoded = decodeSealedShare(encodeSealedShare(sealed));
    expect(decoded.account).toBe(sealed.account);
    expect(Array.from(await unwrapClientShare(decoded, key))).toEqual([9]);
  });
});

// keep `own` referenced so the helper is exercised by the type checker
void own;
