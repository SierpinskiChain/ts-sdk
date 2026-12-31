/**
 * TriWallet connector — dApp wallet integration.
 *
 * Two transports are supported:
 *   1. Popup — opens TriWallet as a popup and communicates via postMessage.
 *   2. Redirect — navigates to TriWallet and back via URL (for PWAs and
 *      docked apps where `window.opener` is unavailable, e.g. Safari).
 *
 * Framework-agnostic. For React bindings, see ./triwallet-react.tsx.
 */
import type { AccountKind } from "./mpc-types.js";

// ── Types ───────────────────────────────────────────────────────────────────

export type DappMethod =
  | "spc_requestAccounts"
  | "spc_sendTransaction"
  | "spc_signMessage"
  | "spc_signTypedData"
  | "spc_hasSbt"
  | "spc_getBalance"
  | "spc_resolveName"
  | "spc_createDid"
  | "spc_grantDelegate"
  | "spc_getAccountKind"
  | "spc_openMpcSession";

export interface DappRequest {
  id: string;
  method: DappMethod;
  params: unknown[];
  origin: string;
  /**
   * Native dApp request marker (TriWallet P31): present only when the caller is
   * a native app (`origin: "native:<app>"`). TriWallet answers such a request
   * over a deep link instead of postMessage/redirect.
   */
  native_app?: NativeAppMarker;
  /**
   * The state id the native app pre-created at its own rendezvous (see
   * `createGrantState`). TriWallet posts a delegated grant to
   * `<rendezvous>/<spc_state>`; without it a large grant cannot be delivered.
   */
  spc_state?: string;
}

/** A native dApp declaration: `origin: "native:<app>"` plus this marker. */
export interface NativeAppMarker {
  /** Custom URL scheme the answer is deep-linked back to (matches `redirect_uri`). */
  scheme: string;
  /** Display label. */
  name?: string;
  /** https base URL of the app's `/api/state`-style rendezvous for large grants. */
  rendezvous?: string;
}

export interface DappResponse {
  id: string;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Result of the wallet's `spc_grantDelegate` — a delegated contract-write session. */
export interface DelegateGrantResult {
  /** The delegate Ed25519 public key (hex). */
  delegate_pubkey: string;
  /** The delegate Ed25519 private key (hex) — a bearer credential for the scope/lifetime. */
  delegate_priv: string;
  delegate_alg: number;
  expiry_ms: number;
  /** Deterministic grant id (for `callerDelegateRevoke`). */
  grant_id: string;
  /** Ready-to-send `callerDelegateGrant` params (includes the owner `proof`). */
  grant_params?: Record<string, unknown>;
}

export interface TxParams {
  from: string;
  to: string;
  amount: string;
  token?: string;
  memo?: string;
  finalityLevel?: number;
}

export interface ProviderConfig {
  walletUrl?: string;
}

// ── Constants ───────────────────────────────────────────────────────────────

export const TRIWALLET_URL = "https://triwallet.org";
const POPUP_WIDTH = 420;
const POPUP_HEIGHT = 680;
const REQUEST_TIMEOUT_MS = 300_000;
const RESPONSE_TYPE = "SPC_RESPONSE";

// sessionStorage keys used by the redirect flow. Namespaced to avoid clashes
// with the host dApp.
const REDIRECT_METHOD_KEY = "spc_wallet_method";
const REDIRECT_MESSAGE_KEY = "spc_wallet_message";

// ── Pending request registry ────────────────────────────────────────────────

let requestCounter = 0;
const pendingRequests = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();

// ── Message listener ────────────────────────────────────────────────────────

function drainSessionStorage(): void {
  if (typeof window === "undefined") return;
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i);
    if (!key?.startsWith("spc_response_")) continue;
    try {
      const raw = sessionStorage.getItem(key);
      if (!raw) continue;
      const response: DappResponse = JSON.parse(raw);
      const pending = pendingRequests.get(response.id);
      if (pending) {
        pendingRequests.delete(response.id);
        sessionStorage.removeItem(key);
        if (response.error) {
          pending.reject(new Error(response.error.message ?? "Request rejected"));
        } else {
          pending.resolve(response.result);
        }
      }
    } catch { /* skip */ }
  }
}

export function listenForWalletResponses(): void {
  if (typeof window === "undefined") return;
  const handler = (event: MessageEvent) => {
    if (event.data?.type === RESPONSE_TYPE) {
      const { id, result, error } = event.data as DappResponse & { type: string };
      const pending = pendingRequests.get(id);
      if (pending) {
        pendingRequests.delete(id);
        if (error) {
          pending.reject(new Error(error.message ?? "Request rejected"));
        } else {
          pending.resolve(result);
        }
      }
    }
  };
  window.addEventListener("message", handler);
  drainSessionStorage();
}

// ── Core connection ─────────────────────────────────────────────────────────

export function connectToTriWallet(
  triWalletUrl: string,
  method: DappMethod,
  params: unknown[] = [],
  origin?: string,
): Promise<unknown> {
  const dappOrigin =
    origin ?? (typeof window !== "undefined" ? window.location.origin : "");

  return new Promise((resolve, reject) => {
    const id = `spc_${++requestCounter}_${Date.now()}`;
    const request: DappRequest = { id, method, params, origin: dappOrigin };

    pendingRequests.set(id, { resolve, reject });

    const timer = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        reject(new Error("TriWallet request timed out"));
      }
    }, REQUEST_TIMEOUT_MS);

    pendingRequests.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });

    const left = window.screenX + (window.outerWidth - POPUP_WIDTH) / 2;
    const top = window.screenY + (window.outerHeight - POPUP_HEIGHT) / 2;
    const payload = encodeURIComponent(JSON.stringify(request));
    const url = `${triWalletUrl}/dapp/connect?spc_request=${payload}`;

    const popup = window.open(
      url, "TriWallet",
      `width=${POPUP_WIDTH},height=${POPUP_HEIGHT},left=${left},top=${top},popup=1`,
    );

    if (!popup) {
      pendingRequests.delete(id);
      clearTimeout(timer);
      reject(new Error("Popup blocked. Please allow popups to connect your wallet."));
      return;
    }

    // The request otherwise settles only on a response or the (multi-minute)
    // timeout, so a user who closes the popup would leave the dApp waiting with
    // no feedback. Poll the handle and reject as soon as it is gone; the
    // response listeners delete the entry on success, which stops this loop.
    const closeWatcher = setInterval(() => {
      if (!pendingRequests.has(id)) {
        clearInterval(closeWatcher);
        return;
      }
      if (!popup.closed) return;
      clearInterval(closeWatcher);
      pendingRequests.delete(id);
      clearTimeout(timer);
      reject(new Error("TriWallet was closed before responding"));
    }, 500);
  });
}

// ── Convenience helpers ─────────────────────────────────────────────────────

export interface TriWalletConnectResult {
  accounts: string[];
  /** Per-account detail: current address, its legacy v1 twin and the pubkey. */
  accountsDetailed?: TriWalletAccount[];
  /** v1 twins of the connected accounts (same key, older width). */
  legacyAccounts?: string[];
  /** v1 → v2 mapping for accounts the user already upgraded in TriWallet. */
  migratedFrom?: Record<string, string>;
  /** Present when the connect request included a challenge. */
  signature?: string;
  pubkey?: string;
  /** Present for a v3 account: ML-DSA binding over the same challenge. */
  pq?: TriWalletPqBinding;
}

export interface TriWalletPqBinding {
  /** v3 address the binding is for (`.sp`). */
  address?: string;
  /** Address-registry algorithm id (4 = Ed25519 ‖ ML-DSA-65). */
  alg?: number;
  /** ML-DSA public key, hex. */
  pqPubkey?: string;
  /** ML-DSA signature over the challenge, hex. */
  pqSignature?: string;
}

export interface TriWalletAccount {
  /** Current address (v2 after an upgrade). */
  address: string;
  /** The legacy v1 address for the same key, when known. */
  legacyAddress?: string;
  /** Hex public key, when the wallet shared it. */
  pubkey?: string;
  /** Optional human name (never substitute this for `address`). */
  spName?: string;
}

export function connectTriWallet(walletUrl = TRIWALLET_URL, challenge?: string): Promise<TriWalletConnectResult> {
  return connectToTriWallet(walletUrl, "spc_requestAccounts", challenge ? ["", challenge] : [])
    .then(normalizeConnectResult);
}

function isString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Normalize every shape `spc_requestAccounts` has returned over time:
 * a bare string array, `{ accounts }`, or the current object with aliases.
 * Older wallets may answer with an spName instead of an address; it is kept in
 * `accountsDetailed[].spName` and never trusted as an address.
 */
export function normalizeConnectResult(raw: unknown): TriWalletConnectResult {
  if (Array.isArray(raw)) {
    return { accounts: raw.filter(isString) };
  }
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { accounts: [] };
    }
  }
  const obj = asObject(parsed);
  if (!obj) return { accounts: [] };

  const accounts = Array.isArray(obj.accounts) ? obj.accounts.filter(isString) : [];
  const legacyAccounts = Array.isArray(obj.legacyAccounts)
    ? obj.legacyAccounts.filter(isString)
    : undefined;
  const migratedFrom = asObject(obj.migratedFrom)
    ? Object.fromEntries(
        Object.entries(obj.migratedFrom as Record<string, unknown>).filter(
          (entry): entry is [string, string] => isString(entry[1]),
        ),
      )
    : undefined;

  let accountsDetailed: TriWalletAccount[] | undefined;
  if (Array.isArray(obj.accountsDetailed)) {
    accountsDetailed = obj.accountsDetailed
      .map(asObject)
      .filter((a): a is Record<string, unknown> => a !== null && isString(a.address))
      .map((a) => ({
        address: a.address as string,
        legacyAddress: isString(a.legacyAddress) ? a.legacyAddress : undefined,
        pubkey: isString(a.pubkey) ? a.pubkey : undefined,
        spName: isString(a.spName) ? a.spName : undefined,
      }));
  }

  return {
    accounts,
    accountsDetailed,
    legacyAccounts,
    migratedFrom,
    signature: isString(obj.signature) ? obj.signature : undefined,
    pubkey: isString(obj.pubkey) ? obj.pubkey : undefined,
    pq: normalizePqBinding(obj.pq),
  };
}

function normalizePqBinding(raw: unknown): TriWalletPqBinding | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;
  const binding: TriWalletPqBinding = {};
  if (isString(obj.address)) binding.address = obj.address;
  if (typeof obj.alg === "number" && Number.isInteger(obj.alg)) binding.alg = obj.alg;
  if (isString(obj.pqPubkey)) binding.pqPubkey = obj.pqPubkey;
  if (isString(obj.pqSignature)) binding.pqSignature = obj.pqSignature;
  return Object.keys(binding).length > 0 ? binding : undefined;
}

/**
 * v1 → v2 map extracted from a connect result. Use it to keep an existing
 * dApp session valid after the user upgrades in TriWallet.
 */
export function addressAliasMap(result: TriWalletConnectResult): Record<string, string> {
  const map: Record<string, string> = { ...(result.migratedFrom ?? {}) };
  for (const account of result.accountsDetailed ?? []) {
    if (account.legacyAddress) map[account.legacyAddress] = account.address;
  }
  return map;
}

/**
 * Resolve an address stored by the dApp to the wallet's current address.
 * Returns `null` when the account is not part of this connection.
 * A bare legacy address is matched through the alias map; a v2 address matches
 * directly. Never compare addresses by length truncation.
 */
export function resolveConnectedAddress(
  result: TriWalletConnectResult,
  storedAddress: string,
): string | null {
  if (!storedAddress) return null;
  const map = addressAliasMap(result);
  const candidates = [storedAddress, map[storedAddress]].filter(isString);
  const match = result.accounts.find((a) => candidates.includes(a));
  return match ?? null;
}

/**
 * TriWallet's post-quantum binding for a v3 account. The wallet returns this
 * alongside the Ed25519 half of `spc_signMessage`; both halves sign the same
 * text, and the v3 address commits to the concatenated hybrid key.
 */
export interface TriWalletPqBinding {
  /** The v3 address the PQ half binds to (when the wallet reports it). */
  address?: string;
  /** Algorithm id: 4 = hybrid Ed25519 ‖ ML-DSA-65. */
  alg?: number;
  /** ML-DSA public key, hex. */
  pqPubkey?: string;
  /** ML-DSA signature over the same text, hex. */
  pqSignature?: string;
}

export interface TriWalletSignResult {
  signature: string; // hex, with or without 0x prefix
  pubkey: string; // hex, with or without 0x prefix
  /**
   * Present for a v3 account: the ML-DSA half of the same signature.
   *
   * A v3 address commits to the full hybrid key, so a bare Ed25519 envelope
   * cannot bind it. Concatenate `pubkey ‖ pq.pqPubkey` and
   * `signature ‖ pq.pqSignature` to build the hybrid envelope the node expects
   * (`caller_alg: 4`, `caller_sig_version: 3`). Absent for v1/v2 accounts and
   * older wallets.
   */
  pq?: TriWalletPqBinding;
}

/** Keep only the recognized PQ fields, so a wallet extension cannot smuggle junk. */
function parsePqBinding(raw: unknown): TriWalletPqBinding | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const out: TriWalletPqBinding = {};
  if (typeof obj.address === "string") out.address = obj.address;
  if (typeof obj.alg === "number") out.alg = obj.alg;
  if (typeof obj.pqPubkey === "string") out.pqPubkey = obj.pqPubkey;
  if (typeof obj.pqSignature === "string") out.pqSignature = obj.pqSignature;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Normalize a TriWallet sign response. TriWallet returns `spc_signMessage` as
 * a JSON-encoded string `{"signature":"0x…","pubkey":"0x…"}` (and older
 * versions returned the signature string directly), while `spc_requestAccounts`
 * can return an object. This handles every shape.
 */
export function parseSignResult(raw: unknown): TriWalletSignResult {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as { signature?: unknown; pubkey?: unknown; pq?: unknown };
      const pq = parsePqBinding(parsed.pq);
      return {
        signature: typeof parsed.signature === "string" ? parsed.signature : raw,
        pubkey: typeof parsed.pubkey === "string" ? parsed.pubkey : "",
        ...(pq ? { pq } : {}),
      };
    } catch {
      return { signature: raw, pubkey: "" };
    }
  }
  const obj = raw as { signature?: unknown; pubkey?: unknown; pq?: unknown } | null | undefined;
  const pq = parsePqBinding(obj?.pq);
  return {
    signature: typeof obj?.signature === "string" ? obj.signature : "",
    pubkey: typeof obj?.pubkey === "string" ? obj.pubkey : "",
    ...(pq ? { pq } : {}),
  };
}

export function signMessageWithTriWallet(
  message: string,
  walletUrl = TRIWALLET_URL,
): Promise<TriWalletSignResult> {
  return connectToTriWallet(walletUrl, "spc_signMessage", [message]).then(parseSignResult);
}

export interface TriWalletSendResult {
  hash: string;
  /** Address the wallet actually signed from (v2 after an upgrade). */
  from?: string;
}

/**
 * Normalize an `spc_sendTransaction` result. The wallet returns `{ hash, from }`;
 * older versions returned the hash directly.
 */
export function parseSendResult(raw: unknown): TriWalletSendResult {
  if (typeof raw === "string") return { hash: raw };
  const obj = asObject(raw);
  return {
    hash: isString(obj?.hash) ? obj.hash : "",
    from: isString(obj?.from) ? obj.from : undefined,
  };
}

/** Submit a transfer; returns the transaction hash (older signature). */
export function sendTransactionViaTriWallet(
  params: TxParams,
  walletUrl = TRIWALLET_URL,
): Promise<string> {
  return sendTransactionViaTriWalletDetailed(params, walletUrl).then((r) => r.hash);
}

/** Submit a transfer and also learn which address the wallet signed from. */
export function sendTransactionViaTriWalletDetailed(
  params: TxParams,
  walletUrl = TRIWALLET_URL,
): Promise<TriWalletSendResult> {
  return connectToTriWallet(walletUrl, "spc_sendTransaction", [params]).then(parseSendResult);
}

// ── Redirect-based flow (for PWAs / docked apps) ────────────────────────────
//
// Safari "Add to Dock" PWAs drop `window.opener`, so the popup flow cannot
// receive TriWallet's response. The redirect flow avoids popups entirely: the
// dApp navigates to TriWallet, and TriWallet navigates back with the result in
// a `spc_response` query param.
//
// Typical usage:
//   if (shouldUseRedirectFlow()) {
//     redirectSignMessage(nonce);           // navigate away…
//   }
//   // …on the page that TriWallet returns to:
//   const res = consumeWalletRedirect();
//   if (res?.method === "spc_signMessage" && !res.error) {
//     const { signature, pubkey } = parseSignResult(res.result);
//   }

/** True when running as an installed PWA (display-mode standalone). */
export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true
  );
}

/**
 * True when the popup flow should be avoided: a standalone PWA on Safari
 * (which drops `window.opener`). Chrome PWAs keep `window.opener`, so they can
 * keep using the popup flow.
 */
export function shouldUseRedirectFlow(): boolean {
  if (typeof window === "undefined") return false;
  const ua = navigator.userAgent;
  return (
    isStandalonePwa() &&
    /safari/i.test(ua) &&
    !/chrome|chromium|crios|edg/i.test(ua)
  );
}

function currentRedirectUri(): string {
  const url = new URL(window.location.href);
  url.searchParams.delete("spc_response");
  return url.toString();
}

function buildRedirectUrl(
  method: DappMethod,
  params: unknown[],
  walletUrl: string,
  returnUri: string,
): string {
  const id = `spc_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const request: DappRequest = {
    id,
    method,
    params,
    origin: typeof window !== "undefined" ? window.location.origin : "",
  };
  const query = new URLSearchParams({
    spc_request: encodeURIComponent(JSON.stringify(request)),
    redirect_uri: returnUri,
  });
  return `${walletUrl}/dapp/connect?${query.toString()}`;
}

/**
 * Low-level redirect request. Navigates the current page to TriWallet; it will
 * return to `returnUri` (defaults to the current URL, minus any stale
 * `spc_response`) with the result in the `spc_response` query param.
 */
export function redirectRequest(
  method: DappMethod,
  params: unknown[] = [],
  walletUrl = TRIWALLET_URL,
  returnUri?: string,
  message?: string,
): void {
  if (typeof window === "undefined") return;
  sessionStorage.setItem(REDIRECT_METHOD_KEY, method);
  if (message != null) {
    sessionStorage.setItem(REDIRECT_MESSAGE_KEY, message);
  } else {
    sessionStorage.removeItem(REDIRECT_MESSAGE_KEY);
  }
  window.location.href = buildRedirectUrl(
    method,
    params,
    walletUrl,
    returnUri ?? currentRedirectUri(),
  );
}

/** Navigate to TriWallet to request accounts, returning via redirect. */
export function redirectConnect(walletUrl = TRIWALLET_URL): void {
  redirectRequest("spc_requestAccounts", [], walletUrl);
}

/** Navigate to TriWallet to sign `message`, returning via redirect. */
export function redirectSignMessage(
  message: string,
  walletUrl = TRIWALLET_URL,
): void {
  redirectRequest("spc_signMessage", [message], walletUrl, undefined, message);
}

/** Navigate to TriWallet to send a transaction, returning via redirect. */
export function redirectSendTransaction(
  params: TxParams,
  walletUrl = TRIWALLET_URL,
): void {
  redirectRequest("spc_sendTransaction", [params], walletUrl);
}

export interface WalletRedirectResult {
  method: DappMethod;
  /** Raw result from TriWallet (see `parseSignResult` for sign messages). */
  result?: unknown;
  /** The message passed to `redirectSignMessage` (spc_signMessage only). */
  message?: string;
  error?: string;
}

/**
 * Read a `spc_response` from the URL after returning from TriWallet, then clear
 * it from the URL and sessionStorage. Returns null when there is nothing to do.
 */
export function consumeWalletRedirect(): WalletRedirectResult | null {
  if (typeof window === "undefined") return null;

  const params = new URLSearchParams(window.location.search);
  const spcResponse = params.get("spc_response");
  if (!spcResponse) return null;

  const method = sessionStorage.getItem(REDIRECT_METHOD_KEY) as DappMethod | null;
  const message = sessionStorage.getItem(REDIRECT_MESSAGE_KEY);

  // Clean up the URL and sessionStorage before resuming.
  params.delete("spc_response");
  const qs = params.toString();
  window.history.replaceState({}, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  sessionStorage.removeItem(REDIRECT_METHOD_KEY);
  sessionStorage.removeItem(REDIRECT_MESSAGE_KEY);

  if (!method) return null;

  let response: { result?: unknown; error?: { message?: string } };
  try {
    response = JSON.parse(decodeURIComponent(spcResponse));
  } catch {
    return { method, error: "Invalid wallet response" };
  }

  if (response.error) {
    return { method, error: response.error.message ?? "Wallet request rejected" };
  }

  return { method, result: response.result, message: message ?? undefined };
}

// ── Native dApp requests (deep link / App Link) ─────────────────────────────
//
// A native app (Flutter/React Native) has no origin and no postMessage: it
// declares `origin: "native:<app>"` + `native_app`, and TriWallet answers by
// navigating to `<redirect_uri>?spc_response=<encoded JSON>`. This is the
// mirror of `apps/triwallet/app/lib/dapp/native-request.ts`.

export const NATIVE_ORIGIN_PREFIX = "native:";

/** `origin: "native:<app>"` — a request from a native app, not a web origin. */
export function isNativeOrigin(origin?: string | null): boolean {
  return typeof origin === "string" && origin.startsWith(NATIVE_ORIGIN_PREFIX) && origin.length > NATIVE_ORIGIN_PREFIX.length;
}

/** The lowercased scheme of a URI, or "" when it has none. */
export function schemeOf(uri?: string | null): string {
  if (!uri) return "";
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(uri);
  return m ? m[1].toLowerCase() : "";
}

const NON_CUSTOM_SCHEMES = new Set(["http", "https", "javascript", "data", "blob", "file", "mailto", "tel", "about"]);

/** True for a custom-scheme URI (`bisco://…`), never for http(s)/javascript/data. */
export function isCustomSchemeUri(uri?: string | null): boolean {
  const s = schemeOf(uri);
  return s.length > 0 && !NON_CUSTOM_SCHEMES.has(s);
}

/** The minimum a native request needs to be buildable. */
export interface NativeRequestOptions {
  /** The app's custom URL scheme (the answer deep-links to `bisco://…`). */
  scheme: string;
  /** Display name shown on TriWallet's approval screen. */
  name?: string;
  /** https base URL the app hosts its `/api/state` rendezvous on (large grants). */
  rendezvous?: string;
  /** The native app identifier for `origin: "native:<app>"` (defaults to `scheme`). */
  appId?: string;
  /**
   * A state id the app already created at its rendezvous (`POST <rendezvous>`
   * → `{state}`), for the delegated grant. `createGrantState()` returns one.
   */
  spcState?: string;
}

/** Build the native `origin` + `native_app` marker for a request. */
export function nativeRequestFields(opts: NativeRequestOptions): {
  origin: string;
  native_app: NativeAppMarker;
  spc_state?: string;
} {
  const scheme = opts.scheme.trim().toLowerCase();
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) {
    throw new Error(`invalid native scheme: ${JSON.stringify(opts.scheme)}`);
  }
  return {
    origin: `${NATIVE_ORIGIN_PREFIX}${opts.appId ?? scheme}`,
    native_app: {
      scheme,
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.rendezvous ? { rendezvous: opts.rendezvous } : {}),
    },
    ...(opts.spcState ? { spc_state: opts.spcState } : {}),
  };
}

/**
 * Build the URL TriWallet opens for a native request:
 * `<walletUrl>/dapp/connect?spc_request=<json>&redirect_uri=<scheme>://…`.
 */
export function buildNativeRequestUrl(
  walletUrl: string,
  method: DappMethod,
  params: unknown[],
  redirectUri: string,
  opts: NativeRequestOptions,
): string {
  if (!isCustomSchemeUri(redirectUri)) {
    throw new Error(`native redirect_uri must use a custom scheme: ${JSON.stringify(redirectUri)}`);
  }
  const fields = nativeRequestFields(opts);
  if (schemeOf(redirectUri) !== fields.native_app.scheme) {
    throw new Error(
      `redirect_uri scheme ${schemeOf(redirectUri)} does not match native_app.scheme ${fields.native_app.scheme}`,
    );
  }
  const request: DappRequest = {
    id: `spc_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    method,
    params,
    ...fields,
  };
  const query = new URLSearchParams({
    spc_request: encodeURIComponent(JSON.stringify(request)),
    redirect_uri: redirectUri,
  });
  return `${walletUrl.replace(/\/+$/, "")}/dapp/connect?${query.toString()}`;
}

/** A response parsed from a native deep link (`<scheme>://…?spc_response=…`). */
export interface NativeResponse {
  id: string;
  result?: unknown;
  error?: { message: string };
}

/** Parse a `spc_response` value from a deep link (URL-encoded JSON). */
export function parseNativeResponse(spcResponse: string): NativeResponse | null {
  if (!spcResponse) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(spcResponse));
  } catch {
    try {
      parsed = JSON.parse(spcResponse);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const o = parsed as { id?: unknown; result?: unknown; error?: unknown };
  if (typeof o.id !== "string" || o.id.length === 0) return null;
  if (o.error && typeof o.error === "object") {
    const msg = (o.error as { message?: unknown }).message;
    return { id: o.id, error: { message: typeof msg === "string" && msg ? msg : "Request rejected" } };
  }
  return { id: o.id, result: o.result };
}

/**
 * Parse a full deep-link callback URL (`bisco://wallet-return?spc_response=…`)
 * into its response. Returns null when the link carries no response.
 */
export function parseNativeCallbackUrl(url: string): NativeResponse | null {
  let spcResponse: string | null = null;
  try {
    spcResponse = new URL(url).searchParams.get("spc_response");
  } catch {
    const m = /[?&]spc_response=([^&#]*)/.exec(url);
    spcResponse = m ? decodeURIComponent(m[1]) : null;
  }
  if (!spcResponse) return null;
  return parseNativeResponse(spcResponse);
}

/**
 * Create a grant state at the app's rendezvous (`POST <rendezvous>` → `{state}`)
 * and return its id. Pass it as `spcState` when building the native request: a
 * `spc_grantDelegate` result is ~15 KB — too large for a deep link — so TriWallet
 * POSTs the grant to `<rendezvous>/<state>` and returns the same id in
 * `spc_grant_state`.
 */
export async function createGrantState(rendezvous: string): Promise<string> {
  const base = rendezvous.replace(/\/+$/, "");
  const res = await fetch(base, { method: "POST", headers: { "content-type": "application/json" } });
  if (!res.ok) throw new Error(`grant state create failed (${res.status})`);
  const body = (await res.json()) as { state?: unknown };
  if (typeof body.state !== "string" || !/^[0-9a-f]{24,64}$/.test(body.state)) {
    throw new Error("grant state create returned no usable state id");
  }
  return body.state;
}

/**
 * Read the delegated grant TriWallet posted to `<rendezvous>/<state>`. Call
 * with the `spc_grant_state` value from the deep link.
 */
export async function fetchGrantState(rendezvous: string, state: string): Promise<unknown> {
  const res = await fetch(`${rendezvous.replace(/\/+$/, "")}/${encodeURIComponent(state)}`);
  if (!res.ok) throw new Error(`grant state read failed (${res.status})`);
  const body = (await res.json()) as { payload?: unknown };
  return body.payload;
}

// ── Provider class ──────────────────────────────────────────────────────────

export class TriWalletProvider {
  private walletUrl: string;
  private connectedAccounts: string[] = [];
  private started = false;

  constructor(config: ProviderConfig = {}) {
    this.walletUrl = config.walletUrl ?? TRIWALLET_URL;
  }

  init(): void {
    if (this.started) return;
    listenForWalletResponses();
    this.started = true;
  }

  async requestAccounts(): Promise<string[]> {
    const accounts = (await connectToTriWallet(this.walletUrl, "spc_requestAccounts")) as string[];
    this.connectedAccounts = accounts;
    return accounts;
  }

  async signMessage(message: string): Promise<string> {
    return connectToTriWallet(this.walletUrl, "spc_signMessage", [message]) as Promise<string>;
  }

  async sendTransaction(params: TxParams): Promise<string> {
    return connectToTriWallet(this.walletUrl, "spc_sendTransaction", [params]) as Promise<string>;
  }

  async signTypedData(data: unknown): Promise<string> {
    return connectToTriWallet(this.walletUrl, "spc_signTypedData", [data]) as Promise<string>;
  }

  async hasSbt(address: string, tokenType: string): Promise<boolean> {
    return connectToTriWallet(this.walletUrl, "spc_hasSbt", [address, tokenType]) as Promise<boolean>;
  }

  async resolveSpName(name: string): Promise<string> {
    return connectToTriWallet(this.walletUrl, "spc_resolveName", [name]) as Promise<string>;
  }

  async createDid(address: string): Promise<string> {
    return connectToTriWallet(this.walletUrl, "spc_createDid", [address]) as Promise<string>;
  }

  /**
   * Delegated contract-write session: ask the wallet to authorize a delegate
   * key for ONE contract method until an expiry. Returns the delegate key and
   * the owner-signed grant (`grant_params` ready for `callerDelegateGrant`).
   */
  async grantDelegate(params: {
    contract: string;
    method: string;
    expiryMs?: number;
    maxUses?: number;
    nonce?: number;
  }): Promise<DelegateGrantResult> {
    return connectToTriWallet(this.walletUrl, "spc_grantDelegate", [params]) as Promise<DelegateGrantResult>;
  }

  /** How the wallet controls `address`: single key or a threshold group. */
  async getAccountKind(address: string): Promise<AccountKind> {
    return connectToTriWallet(this.walletUrl, "spc_getAccountKind", [address]) as Promise<AccountKind>;
  }

  /**
   * Ask the wallet to open an MPC session (biometric/step-up handled inside
   * the wallet). Returns the non-secret session summary — never the token.
   */
  async openMpcSession(params: {
    account?: string;
    autoApprove?: boolean;
    stepUp?: string;
  } = {}): Promise<{ expiresAtMs: number; stepUp: string }> {
    return connectToTriWallet(this.walletUrl, "spc_openMpcSession", [params]) as Promise<{
      expiresAtMs: number;
      stepUp: string;
    }>;
  }

  get accounts(): string[] {
    return this.connectedAccounts;
  }
}
