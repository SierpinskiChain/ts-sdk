/**
 * Coordinator transport + client-side session book (MPC.md §7.3).
 *
 * The client never holds authority the coordinator trusts: it builds and binds
 * the envelope locally, then sends it. The coordinator re-derives the binding
 * and every signer re-checks it, so this client only needs to be *honest about
 * what it asked for*, not authoritative.
 *
 * Session tokens are in-memory only — never `localStorage` — and are dropped on
 * `closeSession()`.
 */
import { assertClientBinding, computeBindingHash } from "./mpc-envelope.js";
import { base64ToBytes as decodeBase64, bytesToBase64Url, randomBytes } from "./mpc-bytes.js";
import {
  MpcError,
  mpcFail,
  normalizeMpcErrorCode,
  type MpcSession,
  type SignRequestEnvelope,
  type SignResult,
  type StepUpMode,
} from "./mpc-types.js";

export interface MpcClientConfig {
  /** Coordinator base URL, e.g. `https://mpc.bank.example`. */
  coordinatorUrl: string;
  /** Bearer token issued by the bank/IdP for this device. */
  authToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  deviceAttestation?: string;
  /** Default session lifetime (15 minutes). */
  sessionTtlMs?: number;
}

export interface MpcCallerAuth {
  /** Role presented to the policy engine (`required_role`). */
  role?: number;
  /** dApp origin; the coordinator hashes this for the bound-origin check. */
  dappOrigin: string;
  /** Optional Merkle allowlist proof material. */
  allowlistProof?: string[];
  allowlistIndex?: number;
}

export interface OpenSessionOptions {
  /** Ask the coordinator to auto-approve inside the session (policy decides). */
  autoApprove?: boolean;
  stepUp?: StepUpMode;
  ttlMs?: number;
  deviceAttestation?: string;
}

export type StepUpHandler = (mode: StepUpMode) => Promise<void> | void;

export interface SignCallOptions {
  signal?: AbortSignal;
}

export interface CoordinatorHealth {
  ok: boolean;
  backend: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SESSION_TTL_MS = 15 * 60_000;
const SIGNATURE_BYTES = 64;

export class MpcClient {
  readonly #url: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #deviceAttestation: string;
  readonly #sessionTtlMs: number;
  #session: MpcSession | null = null;

  constructor(config: MpcClientConfig) {
    if (!config.coordinatorUrl) mpcFail("INVALID_ENVELOPE", "coordinatorUrl is required");
    if (!config.authToken) mpcFail("UNAUTHORIZED", "authToken is required");
    this.#url = config.coordinatorUrl.replace(/\/+$/, "");
    this.#token = config.authToken;
    this.#fetch = config.fetchImpl ?? fetch;
    this.#timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#now = config.now ?? (() => Date.now());
    this.#deviceAttestation = config.deviceAttestation ?? "webauthn";
    this.#sessionTtlMs = config.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  /** The live session, or `null` when closed/expired. */
  get session(): MpcSession | null {
    if (this.#session && this.#session.expiresAtMs <= this.#now()) {
      this.#session = null;
    }
    return this.#session;
  }

  /** Open an in-memory session. The token is never persisted. */
  openSession(opts: OpenSessionOptions = {}): MpcSession {
    const session: MpcSession = {
      token: bytesToBase64Url(randomBytes(32)),
      expiresAtMs: this.#now() + (opts.ttlMs ?? this.#sessionTtlMs),
      autoApprove: opts.autoApprove ?? true,
      stepUp: opts.stepUp ?? "none",
      deviceAttestation: opts.deviceAttestation ?? this.#deviceAttestation,
    };
    this.#session = session;
    return { ...session };
  }

  /** Drop the token. Best-effort: JS strings cannot be wiped in place. */
  closeSession(): void {
    this.#session = null;
  }

  /**
   * Run the local approval step (biometric / passcode). This is a *device-side*
   * gate that unwraps the client share; it does not by itself grant server
   * authority, which the coordinator's policy still decides.
   */
  async requestStepUp(mode: StepUpMode = "biometric", handler?: StepUpHandler): Promise<void> {
    if (mode === "none") return;
    if (!handler) {
      mpcFail("SESSION_NOT_APPROVED", `step-up '${mode}' requires an approval handler`);
    }
    try {
      await handler(mode);
    } catch (err) {
      if (err instanceof MpcError) throw err;
      mpcFail("SESSION_NOT_APPROVED", "step-up was not completed", String(err));
    }
    if (this.#session) this.#session.stepUp = mode;
  }

  /** Sign one envelope. `request_id` is the idempotency key. */
  async sign(
    request: SignRequestEnvelope,
    auth: MpcCallerAuth,
    opts: SignCallOptions = {},
  ): Promise<SignResult> {
    assertClientBinding(request);
    const expectedHash = computeBindingHash(request);

    const withSession: SignRequestEnvelope = { ...request };
    if (!withSession.session && this.session) {
      withSession.session = {
        session_token: this.#session!.token,
        auto_approve: this.#session!.autoApprove,
        step_up: this.#session!.stepUp,
        device_attestation: this.#session!.deviceAttestation,
      };
    }

    const body: Record<string, unknown> = {
      request: withSession,
      auth: authBody(auth),
    };

    const res = await this.#post("/v1/sign", body, request.request_id, opts.signal);

    if (res.account !== request.account) {
      mpcFail("BINDING_MISMATCH", "coordinator signed a different account");
    }
    if (res.tx_hash !== expectedHash) {
      mpcFail("BINDING_MISMATCH", "coordinator returned a signature for a different binding");
    }
    if (typeof res.signature !== "string" || decodeBase64(res.signature).length !== SIGNATURE_BYTES) {
      mpcFail("SIGNATURE_INVALID", "coordinator returned a malformed signature");
    }
    return res;
  }

  /** Coordinator liveness + which FROST backend it is using. */
  async health(): Promise<CoordinatorHealth> {
    const res = await this.#get("/v1/health");
    return {
      ok: res.ok === true,
      backend: typeof res.backend === "string" ? res.backend : "unknown",
    };
  }

  // ── Transport ──────────────────────────────────────────────────────────────

  async #post(
    path: string,
    body: unknown,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<SignResult> {
    const raw = await this.#request(path, {
      method: "POST",
      body: JSON.stringify(body),
      idempotencyKey,
      signal,
    });
    return raw as unknown as SignResult;
  }

  async #get(path: string): Promise<Record<string, unknown>> {
    return this.#request(path, { method: "GET" });
  }

  async #request(
    path: string,
    opts: {
      method: "GET" | "POST";
      body?: string;
      idempotencyKey?: string;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    const forwardAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener("abort", forwardAbort, { once: true });
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#token}`,
    };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;

    try {
      const res = await this.#fetch(`${this.#url}${path}`, {
        method: opts.method,
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) throw errorFromResponse(json, res.status);
      if (!json || typeof json !== "object") {
        mpcFail("INTERNAL", "coordinator returned a non-object response");
      }
      return json;
    } catch (err) {
      if (err instanceof MpcError) throw err;
      if (isAbortError(err)) {
        return mpcFail("ROUND_TIMEOUT", "coordinator request timed out");
      }
      return mpcFail("UPSTREAM_UNAVAILABLE", "coordinator is unreachable", String(err));
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", forwardAbort);
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function authBody(auth: MpcCallerAuth): Record<string, unknown> {
  const out: Record<string, unknown> = {
    role: auth.role ?? 0,
    dapp_origin: auth.dappOrigin,
  };
  if (auth.allowlistProof) out.allowlist_proof = auth.allowlistProof;
  if (auth.allowlistIndex !== undefined) out.allowlist_index = auth.allowlistIndex;
  return out;
}

function errorFromResponse(json: Record<string, unknown> | null, status: number): MpcError {
  const raw = json?.error as Record<string, unknown> | undefined;
  let code = normalizeMpcErrorCode(raw?.code);
  if (code === "INTERNAL" && status === 401) code = "UNAUTHORIZED";
  const message =
    typeof raw?.message === "string" ? raw.message : `coordinator returned HTTP ${status}`;
  const detail = typeof raw?.detail === "string" ? raw.detail : undefined;
  return new MpcError(code, message, detail);
}

function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}
