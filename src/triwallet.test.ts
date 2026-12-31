import { afterEach, describe, expect, test } from "bun:test";
import {
  addressAliasMap,
  buildNativeRequestUrl,
  consumeWalletRedirect,
  createGrantState,
  isCustomSchemeUri,
  isNativeOrigin,
  isStandalonePwa,
  nativeRequestFields,
  normalizeConnectResult,
  parseNativeCallbackUrl,
  parseNativeResponse,
  parseSendResult,
  parseSignResult,
  redirectConnect,
  redirectRequest,
  redirectSignMessage,
  resolveConnectedAddress,
  schemeOf,
  shouldUseRedirectFlow,
} from "./triwallet.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

const originalWindow = globalThis.window;
const originalNavigator = globalThis.navigator;
const originalSessionStorage = globalThis.sessionStorage;

function mockEnv(search = "") {
  const store = new Map<string, string>();
  const sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };

  let href = "https://vimo.test/login" + search;
  const location = {
    search,
    pathname: "/login",
    href,
    origin: "https://vimo.test",
  };
  const replaceStateCalls: Array<[unknown, string, string]> = [];
  const history = {
    replaceState: (_s: unknown, _t: string, url: string) => {
      replaceStateCalls.push([_s, _t, url]);
    },
  };
  const matchMedia = () => ({ matches: false });

  globalThis.sessionStorage = sessionStorage as unknown as Storage;
  globalThis.navigator = {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/605 Safari/605",
    standalone: false,
  } as unknown as Navigator;
  globalThis.window = {
    location,
    history,
    matchMedia,
    screenX: 0,
    screenY: 0,
    outerWidth: 1280,
    outerHeight: 800,
  } as unknown as Window & typeof globalThis;

  return { store, location, history, replaceStateCalls };
}

afterEach(() => {
  globalThis.window = originalWindow;
  globalThis.navigator = originalNavigator;
  globalThis.sessionStorage = originalSessionStorage;
});

function encodeResponse(message: unknown): string {
  return encodeURIComponent(JSON.stringify(message));
}

// ── parseSignResult ──────────────────────────────────────────────────────────

describe("parseSignResult", () => {
  test("parses a JSON-string sign result", () => {
    const out = parseSignResult(JSON.stringify({ signature: "0xabc", pubkey: "0xdef" }));
    expect(out.signature).toBe("0xabc");
    expect(out.pubkey).toBe("0xdef");
  });

  test("falls back to the raw string as signature when not JSON", () => {
    const out = parseSignResult("plain-signature");
    expect(out.signature).toBe("plain-signature");
    expect(out.pubkey).toBe("");
  });

  test("reads an object sign result", () => {
    const out = parseSignResult({ signature: "0xabc", pubkey: "0xdef" });
    expect(out.signature).toBe("0xabc");
    expect(out.pubkey).toBe("0xdef");
  });

  test("keeps the v3 PQ binding from an object result", () => {
    const pq = {
      address: "11111111111111111111111111111111111111111111.sp",
      alg: 4,
      pqPubkey: "0x" + "33".repeat(1952),
      pqSignature: "0x" + "44".repeat(3309),
    };
    const out = parseSignResult({ signature: "0xabc", pubkey: "0xdef", pq });
    expect(out.pq).toEqual(pq);
  });

  test("keeps the v3 PQ binding from a JSON-string result", () => {
    const pq = { alg: 4, pqPubkey: "0x33", pqSignature: "0x44" };
    const out = parseSignResult(
      JSON.stringify({ signature: "0xabc", pubkey: "0xdef", pq }),
    );
    expect(out.pq).toEqual(pq);
  });

  test("drops unknown PQ fields and ignores a non-object pq", () => {
    const out = parseSignResult({ signature: "s", pubkey: "p", pq: { alg: 4, junk: "x" } });
    expect(out.pq).toEqual({ alg: 4 });

    const none = parseSignResult({ signature: "s", pubkey: "p", pq: "nope" });
    expect(none.pq).toBeUndefined();
  });
});

// ── isStandalonePwa / shouldUseRedirectFlow ──────────────────────────────────

describe("isStandalonePwa", () => {
  test("returns true when display-mode is standalone", () => {
    mockEnv();
    (globalThis.window as unknown as { matchMedia: () => { matches: boolean } }).matchMedia =
      () => ({ matches: true });
    expect(isStandalonePwa()).toBe(true);
  });

  test("returns false when not standalone", () => {
    mockEnv();
    expect(isStandalonePwa()).toBe(false);
  });
});

describe("shouldUseRedirectFlow", () => {
  test("true for standalone Safari", () => {
    mockEnv();
    (globalThis.window as unknown as { matchMedia: () => { matches: boolean } }).matchMedia =
      () => ({ matches: true });
    (globalThis.navigator as unknown as { userAgent: string }).userAgent =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17) AppleWebKit/605 (KHTML, like Gecko) Version/17 Safari/605";
    expect(shouldUseRedirectFlow()).toBe(true);
  });

  test("false for standalone Chrome", () => {
    mockEnv();
    (globalThis.window as unknown as { matchMedia: () => { matches: boolean } }).matchMedia =
      () => ({ matches: true });
    (globalThis.navigator as unknown as { userAgent: string }).userAgent =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17) AppleWebKit/605 (KHTML, like Gecko) CriOS/126 Mobile Safari/605";
    expect(shouldUseRedirectFlow()).toBe(false);
  });
});

// ── redirect helpers ─────────────────────────────────────────────────────────

describe("redirectRequest", () => {
  test("stores method and navigates to TriWallet with redirect_uri", () => {
    const { store, location } = mockEnv();
    redirectRequest("spc_signMessage", ["nonce-1"]);

    expect(store.get("spc_wallet_method")).toBe("spc_signMessage");
    expect(location.href).toContain("https://triwallet.org/dapp/connect?");
    expect(location.href).toContain("spc_request=");
    expect(location.href).toContain("redirect_uri=");
  });
});

describe("redirectConnect", () => {
  test("stores requestAccounts method", () => {
    const { store } = mockEnv();
    redirectConnect();
    expect(store.get("spc_wallet_method")).toBe("spc_requestAccounts");
  });
});

describe("redirectSignMessage", () => {
  test("stores the message and sign method", () => {
    const { store } = mockEnv();
    redirectSignMessage("nonce-42");
    expect(store.get("spc_wallet_method")).toBe("spc_signMessage");
    expect(store.get("spc_wallet_message")).toBe("nonce-42");
  });
});

// ── consumeWalletRedirect ────────────────────────────────────────────────────

describe("consumeWalletRedirect", () => {
  test("returns raw sign result + message and clears URL/state", () => {
    const { store, replaceStateCalls } = mockEnv(
      "?spc_response=" + encodeResponse({ result: JSON.stringify({ signature: "0xabc", pubkey: "0xdef" }) }),
    );
    store.set("spc_wallet_method", "spc_signMessage");
    store.set("spc_wallet_message", "nonce-1");

    const out = consumeWalletRedirect();

    expect(out?.method).toBe("spc_signMessage");
    expect(out?.message).toBe("nonce-1");
    expect(out?.result).toBe(JSON.stringify({ signature: "0xabc", pubkey: "0xdef" }));
    expect(replaceStateCalls.length).toBe(1);
    expect(replaceStateCalls[0][2]).toBe("/login");
    expect(store.get("spc_wallet_method")).toBeUndefined();
    expect(store.get("spc_wallet_message")).toBeUndefined();
  });

  test("surfaces a wallet error", () => {
    const { store } = mockEnv(
      "?spc_response=" + encodeResponse({ error: { message: "User rejected" } }),
    );
    store.set("spc_wallet_method", "spc_signMessage");

    const out = consumeWalletRedirect();

    expect(out?.method).toBe("spc_signMessage");
    expect(out?.error).toBe("User rejected");
  });

  test("returns null when there is no spc_response", () => {
    mockEnv("?foo=bar");
    expect(consumeWalletRedirect()).toBeNull();
  });
});

describe("TriWallet v1→v2 migration compatibility", () => {
  const V1 = "57UwQ6QfKqgK.sp";
  const V2 = "6twJ7NGdpFm73sgy4jbmtp.sp";

  test("normalizes a legacy bare string-array response", () => {
    expect(normalizeConnectResult([V1])).toEqual({ accounts: [V1] });
  });

  test("normalizes the legacy { accounts } object", () => {
    expect(normalizeConnectResult({ accounts: [V1] }).accounts).toEqual([V1]);
  });

  test("keeps aliases from an upgraded wallet", () => {
    const result = normalizeConnectResult({
      accounts: [V2],
      legacyAccounts: [V1],
      migratedFrom: { [V1]: V2 },
      accountsDetailed: [{ address: V2, legacyAddress: V1, pubkey: "0xabc", spName: "alice.sp" }],
      pubkey: "0xabc",
      signature: "0xsig",
    });

    expect(result.accounts).toEqual([V2]);
    expect(result.legacyAccounts).toEqual([V1]);
    expect(result.accountsDetailed?.[0]).toEqual({
      address: V2,
      legacyAddress: V1,
      pubkey: "0xabc",
      spName: "alice.sp",
    });
    expect(addressAliasMap(result)).toEqual({ [V1]: V2 });
  });

  test("preserves the v3 PQ binding from a connect result", () => {
    const result = normalizeConnectResult({
      accounts: [V2],
      signature: "0xsig",
      pubkey: "0xabc",
      pq: {
        address: V2,
        alg: 4,
        pqPubkey: "0xpqpk",
        pqSignature: "0xpqsig",
        ignored: "drop me",
      },
    });

    expect(result.pq).toEqual({
      address: V2,
      alg: 4,
      pqPubkey: "0xpqpk",
      pqSignature: "0xpqsig",
    });
  });

  test("derives the alias map from per-account detail when no map is sent", () => {
    const result = normalizeConnectResult({
      accounts: [V2],
      accountsDetailed: [{ address: V2, legacyAddress: V1 }],
    });
    expect(addressAliasMap(result)).toEqual({ [V1]: V2 });
  });

  test("resolves a stored v1 session to the current v2 address", () => {
    const result = normalizeConnectResult({ accounts: [V2], migratedFrom: { [V1]: V2 } });
    expect(resolveConnectedAddress(result, V1)).toBe(V2);
    expect(resolveConnectedAddress(result, V2)).toBe(V2);
    expect(resolveConnectedAddress(result, "unrelated0001.sp")).toBeNull();
  });

  test("parses send results from both shapes", () => {
    expect(parseSendResult("0xhash")).toEqual({ hash: "0xhash" });
    expect(parseSendResult({ hash: "0xhash", from: V2 })).toEqual({ hash: "0xhash", from: V2 });
    expect(parseSendResult(null)).toEqual({ hash: "" });
  });

  test("malformed payloads never throw", () => {
    expect(normalizeConnectResult("not-json").accounts).toEqual([]);
    expect(normalizeConnectResult({ accounts: [1, null, V2] }).accounts).toEqual([V2]);
  });
});

describe("native dApp requests (TriWallet P31)", () => {
  const STATE = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const opts = {
    scheme: "bisco",
    name: "BISCO",
    rendezvous: "https://bisco.cc/api/state",
    spcState: STATE,
  };

  test("native origin detection and scheme helpers", () => {
    expect(isNativeOrigin("native:bisco")).toBe(true);
    expect(isNativeOrigin("https://bisco.cc")).toBe(false);
    expect(schemeOf("bisco://wallet-return")).toBe("bisco");
    expect(isCustomSchemeUri("bisco://wallet-return")).toBe(true);
    expect(isCustomSchemeUri("https://bisco.cc/cb")).toBe(false);
    expect(isCustomSchemeUri("javascript:alert(1)")).toBe(false);
  });

  test("nativeRequestFields builds origin + marker and validates the scheme", () => {
    expect(nativeRequestFields(opts)).toEqual({
      origin: "native:bisco",
      native_app: { scheme: "bisco", name: "BISCO", rendezvous: "https://bisco.cc/api/state" },
      spc_state: STATE,
    });
    // no optional fields
    expect(nativeRequestFields({ scheme: "Bisco" })).toEqual({
      origin: "native:bisco",
      native_app: { scheme: "bisco" },
    });
    expect(() => nativeRequestFields({ scheme: "a b" })).toThrow();
  });

  test("buildNativeRequestUrl carries the native marker and redirect_uri", () => {
    const url = buildNativeRequestUrl(
      "https://triwallet.org",
      "spc_signMessage",
      ["hello"],
      "bisco://wallet-return",
      opts,
    );
    expect(url.startsWith("https://triwallet.org/dapp/connect?")).toBe(true);
    const q = new URLSearchParams(url.split("?")[1]);
    expect(q.get("redirect_uri")).toBe("bisco://wallet-return");
    const req = JSON.parse(decodeURIComponent(q.get("spc_request")!));
    expect(req.origin).toBe("native:bisco");
    expect(req.native_app.scheme).toBe("bisco");
    expect(req.native_app.rendezvous).toBe("https://bisco.cc/api/state");
    expect(req.spc_state).toBe(STATE);
    expect(req.method).toBe("spc_signMessage");
  });

  test("buildNativeRequestUrl refuses non-custom or mismatched redirect_uri", () => {
    expect(() => buildNativeRequestUrl("https://triwallet.org", "spc_signMessage", [], "https://bisco.cc/cb", opts)).toThrow();
    expect(() => buildNativeRequestUrl("https://triwallet.org", "spc_signMessage", [], "evil://cb", opts)).toThrow();
    expect(() => buildNativeRequestUrl("https://triwallet.org", "spc_signMessage", [], null as unknown as string, opts)).toThrow();
  });

  test("parseNativeResponse reads the encoded spc_response payload", () => {
    const encoded = encodeURIComponent(
      JSON.stringify({ type: "SPC_RESPONSE", id: "spc_1", result: { signature: "s" } }),
    );
    expect(parseNativeResponse(encoded)).toEqual({ id: "spc_1", result: { signature: "s" } });
    const err = parseNativeResponse(encodeURIComponent(JSON.stringify({ id: "spc_1", error: { message: "nope" } })));
    expect(err).toEqual({ id: "spc_1", error: { message: "nope" } });
    expect(parseNativeResponse("")).toBeNull();
    expect(parseNativeResponse("not json")).toBeNull();
    // no id → unusable
    expect(parseNativeResponse(encodeURIComponent(JSON.stringify({ result: 1 })))).toBeNull();
  });

  test("parseNativeCallbackUrl reads a full deep link", () => {
    const link = `bisco://wallet-return?spc_response=${encodeURIComponent(
      JSON.stringify({ id: "spc_1", result: { ok: true } }),
    )}`;
    expect(parseNativeCallbackUrl(link)).toEqual({ id: "spc_1", result: { ok: true } });
    expect(parseNativeCallbackUrl("bisco://wallet-return")).toBeNull();
  });

  test("createGrantState POSTs the rendezvous and validates the returned id", async () => {
    let seen: string[] = [];
    const prevFetch = globalThis.fetch;
    (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      seen.push(`${init?.method ?? "GET"} ${url}`);
      return new Response(JSON.stringify({ state: STATE }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    try {
      expect(await createGrantState("https://bisco.cc/api/state/")).toBe(STATE);
      expect(seen[0]).toBe("POST https://bisco.cc/api/state");
    } finally {
      (globalThis as any).fetch = prevFetch;
    }
  });

  test("createGrantState rejects a malformed state id", async () => {
    const prevFetch = globalThis.fetch;
    (globalThis as any).fetch = async () =>
      new Response(JSON.stringify({ state: "0123456789abcdef" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    try {
      await expect(createGrantState("https://bisco.cc/api/state")).rejects.toThrow();
    } finally {
      (globalThis as any).fetch = prevFetch;
    }
  });
});
