/**
 * Fractal site hosting client + static-site build helpers.
 *
 * Mirrors the node's `site*` RPCs (`zig/src/core/rpc_server/handlers/site.zig`)
 * and the blob gateway (`services/storage-gateway`) wire shapes from
 * `docs/fractal.md`.
 *
 * - `SiteClient` — publish / renew / domain / retire / get / list / resolve.
 * - `manifestFromDir(dir)` — walk a built static site → manifest + blobs
 *   (Node/Bun only; imports `node:fs` lazily).
 * - `uploadBlobs(files, gatewayUrl)` — idempotent `PUT /blob/:hash`.
 */
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";
import { base58Encode } from "./base58.js";
import type { SierpinskiClient } from "./client.js";

export interface ManifestFile {
  /** blake3 hex of the file bytes. */
  h: string;
  /** Byte length. */
  len: number;
  /** Content type. */
  ct: string;
}

export interface Manifest {
  v: 1;
  entry: string;
  fallback?: string;
  files: Record<string, ManifestFile>;
  /** Optional declarative routing (see {@link Routes}). */
  routes?: Routes;
}

/** A redirect target: a path string, or a path with an explicit status. */
export type RedirectTarget = string | { to: string; status?: number };

export interface RouteRedirect {
  to: string;
  /** 301 (permanent, default), 302, 307 or 308. */
  status?: number;
}

/**
 * Declarative routing stored in the manifest (content-addressed via
 * `manifest_hash`, so it is signed on chain with the site).
 *
 * Pattern keys support an exact path (`/old`) or a trailing `*` wildcard
 * (`/app/*` → the remainder is substituted for `*` in the target).
 */
export interface Routes {
  /** Old path → new path, or `{ to, status }`. Default status 301. */
  redirects?: Record<string, RedirectTarget>;
  /** Path pattern → file path served at that path (no redirect). */
  rewrites?: Record<string, string>;
  /** Path pattern → headers added to the response. */
  headers?: Record<string, Record<string, string>>;
  /** Serve `/foo.html` at `/foo` (and `/foo/`). Default false. */
  cleanUrls?: boolean;
  /** File served with status 404 when nothing else matches (e.g. `/404.html`). */
  notFound?: string;
}

export interface SiteRecord {
  site_id: string;
  /** Derived v3 `.sp` address (47 chars), unique per (owner, name). */
  address: string;
  owner: string;
  name: string;
  manifest_hash: string;
  entry: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  /** 0 active, 1 parked (expired), 2 retired. */
  status: 0 | 1 | 2;
}

export interface SitePublishResult {
  status: string;
  pending: boolean;
}

export interface SiteRenewParams {
  siteId: string | number | bigint;
  address?: string;
  periods?: number;
}

/** The DNS TXT record name/value a domain owner publishes to prove control. */
export interface DomainTxtRecord {
  name: string;
  type: "TXT";
  value: string;
}

/** Params for {@link SiteClient.prepare} (mirrors the write's params + `op`). */
export interface SitePrepareParams {
  op: "sitePublish" | "siteRenew" | "siteDomainAdd" | "siteDomainDel" | "siteDomainVerify" | "siteRetire";
  address: string;
  nonce: number;
  now?: number;
  [k: string]: unknown;
}

/** The output of `sitePrepare` — sign `preimage`, send `now` back on the write. */
export interface PreparedSiteOp {
  op: string;
  principal: string;
  opType: number;
  opHash: string;
  nonce: number;
  now: number;
  preimage: string;
}

export interface SitePublishParams {
  name: string;
  /** blake3 hex of the manifest blob. */
  manifestHash: string;
  entry?: string;
  periods?: number;
  /** Owner `.sp` address; sent as `caller_principal` on the write. */
  address?: string;
}

export interface SiteClientOptions {
  /** Default owner address / caller principal for writes. */
  address?: string;
}

/** Domain tag for the derived site v3 address. Changing it is chain-breaking. */
export const SITE_ADDRESS_DOMAIN = "sierpinski-site-v3";
/** Domain tag for the v3 address → u64 principal mapping (`address.zig`). */
export const ADDR_U64_V3_DOMAIN = "sierpinski-address-u64-v3";
/** Full v3 `.sp` address length (44 base58 body + ".sp"). */
export const SITE_ADDRESS_LEN = 47;
const SITE_ADDRESS_BODY_LEN = 44;

export const DEFAULT_ENTRY = "/index.html";
export const SITE_FALLBACK_NAME = "index.html";
export const PERIOD_SECS = 30 * 24 * 60 * 60;
export const MAX_PERIODS = 12;

const TEXT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  wasm: "application/wasm",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  pdf: "application/pdf",
  zip: "application/zip",
};

/** Content-type by file extension, with a safe octet-stream default. */
export function contentTypeFor(path: string): string {
  const clean = path.split(/[?#]/)[0];
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = clean.slice(dot + 1).toLowerCase();
  return TEXT_TYPES[ext] ?? "application/octet-stream";
}

/** blake3 of raw bytes as lowercase hex. */
export function hashBytes(bytes: Uint8Array): string {
  return bytesToHex(blake3(bytes));
}

/** Normalize a relative file path to a URL path (`("/") + segments`). */
export function sitePathFor(relPath: string): string {
  const parts = relPath.replace(/\\/g, "/").split("/").filter((p) => p.length > 0 && p !== ".");
  return "/" + parts.join("/");
}

export interface BuiltSite {
  manifest: Manifest;
  /** `blake3(manifest JSON bytes)` hex. */
  manifestHash: string;
  /** Manifest JSON bytes (what gets uploaded as a blob). */
  manifestBytes: Uint8Array;
  /** Unique blobs by hash, with the URL path of the first occurrence. */
  blobs: Map<string, { bytes: Uint8Array; contentType: string }>;
  /** All files (path → bytes), for callers that want to iterate. */
  files: Map<string, Uint8Array>;
}

/**
 * Build a manifest + blob map from an in-memory file map (path → bytes).
 * Paths are normalized and the manifest is deterministic (sorted file keys).
 */
export function buildManifest(
  files: Map<string, Uint8Array>,
  opts: {
    entry?: string;
    fallback?: string | null;
    routes?: Routes;
  } = {},
): BuiltSite {
  const entry = normalizePath(opts.entry ?? DEFAULT_ENTRY);
  const out: Record<string, ManifestFile> = {};
  const blobs = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const sorted = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  for (const [rel, bytes] of sorted) {
    const path = normalizePath(sitePathFor(rel));
    const hash = hashBytes(bytes);
    const ct = contentTypeFor(path);
    out[path] = { h: hash, len: bytes.byteLength, ct };
    if (!blobs.has(hash)) blobs.set(hash, { bytes, contentType: ct });
  }

  let fallback = opts.fallback;
  if (fallback === undefined) {
    fallback = out[entry] ? entry : out[DEFAULT_ENTRY] ? DEFAULT_ENTRY : undefined;
  }

  const routes = normalizeRoutes(opts.routes);
  const manifest: Manifest = {
    v: 1,
    entry,
    ...(fallback ? { fallback: normalizePath(fallback) } : {}),
    ...(routes ? { routes } : {}),
    files: out,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  return {
    manifest,
    manifestHash: hashBytes(manifestBytes),
    manifestBytes,
    blobs,
    files,
  };
}

/**
 * v3 address → u64 principal, mirroring `address.toU64Blake3V3`:
 *   u64 = LE_u64( blake3("sierpinski-address-u64-v3" ‖ body)[0..8] )
 * where `body` is the 44-char address without `.sp`.
 */
export function addressToPrincipal(address: string): bigint {
  if (!/^[1-9A-HJ-NP-Za-km-z]{44}\.sp$/.test(address)) {
    throw new Error(`invalid v3 .sp address: ${address}`);
  }
  const body = address.slice(0, SITE_ADDRESS_BODY_LEN);
  const digest = blake3(
    new Uint8Array([...new TextEncoder().encode(ADDR_U64_V3_DOMAIN), ...new TextEncoder().encode(body)]),
  );
  let out = 0n;
  for (let i = 7; i >= 0; i--) out = (out << 8n) | BigInt(digest[i]);
  return out;
}

/**
 * Derived v3 `.sp` address for a site from the owner's u64 principal:
 *   body = Base58(blake3("sierpinski-site-v3" ‖ owner_le64 ‖ name)[0..32])
 *          left-padded with '1' to 44 chars, then ".sp".
 *
 * Must match `SiteEngine.deriveSiteAddress` in the Zig node byte-for-byte.
 */
export function siteAddressFromPrincipal(owner: bigint, name: string): string {
  if (owner < 0n || owner >= 1n << 64n) throw new Error("owner principal out of u64 range");
  const preimage = new Uint8Array(SITE_ADDRESS_DOMAIN.length + 8 + name.length);
  const tag = new TextEncoder().encode(SITE_ADDRESS_DOMAIN);
  preimage.set(tag, 0);
  let off = tag.length;
  for (let i = 0; i < 8; i++) {
    preimage[off + i] = Number((owner >> BigInt(8 * i)) & 0xffn);
  }
  off += 8;
  preimage.set(new TextEncoder().encode(name), off);
  const digest = blake3(preimage);
  const body = base58Encode(digest).padStart(SITE_ADDRESS_BODY_LEN, "1");
  return `${body}.sp`;
}

/** Derived v3 `.sp` address for a site from the owner's `.sp` address. */
export function siteAddress(ownerAddress: string, name: string): string {
  return siteAddressFromPrincipal(addressToPrincipal(ownerAddress), name);
}

/** True when `addr` is a well-formed 47-char v3 `.sp` address. */
export function isV3SpAddress(addr: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{44}\.sp$/.test(addr);
}

function normalizePath(p: string): string {
  const clean = sitePathFor(p);
  return clean.length > 1 && clean.endsWith("/") ? clean.slice(0, -1) : clean;
}

function normalizeRouteKey(key: string): string {
  // Keep a trailing `*` wildcard; normalise the rest like a path.
  if (key.endsWith("*")) {
    const base = key.slice(0, -1);
    const n = normalizePath(base);
    return (n === "/" ? "/" : n + "/") + "*";
  }
  return normalizePath(key);
}

/** Normalise a Routes object (paths, statuses) and drop empty sections. */
export function normalizeRoutes(routes: Routes | undefined): Routes | undefined {
  if (!routes) return undefined;
  const out: Routes = {};

  if (routes.redirects) {
    const redirects: Record<string, RedirectTarget> = {};
    for (const [k, v] of Object.entries(routes.redirects)) {
      const key = normalizeRouteKey(k);
      if (typeof v === "string") {
        redirects[key] = v.startsWith("http://") || v.startsWith("https://") ? v : normalizePath(v) + (key.endsWith("*") && !v.endsWith("*") ? "*" : "");
      } else {
        const status = clampRedirectStatus(v.status);
        redirects[key] = { ...(v.status !== undefined ? { status } : {}), to: v.to.startsWith("http") ? v.to : normalizePath(v.to) + (key.endsWith("*") && !v.to.endsWith("*") ? "*" : "") };
      }
    }
    if (Object.keys(redirects).length > 0) out.redirects = redirects;
  }

  if (routes.rewrites) {
    const rewrites: Record<string, string> = {};
    for (const [k, v] of Object.entries(routes.rewrites)) {
      rewrites[normalizeRouteKey(k)] = normalizePath(v);
    }
    if (Object.keys(rewrites).length > 0) out.rewrites = rewrites;
  }

  if (routes.headers) {
    const headers: Record<string, Record<string, string>> = {};
    for (const [k, v] of Object.entries(routes.headers)) {
      const clean: Record<string, string> = {};
      for (const [hk, hv] of Object.entries(v)) clean[hk.toLowerCase()] = String(hv);
      if (Object.keys(clean).length > 0) headers[normalizeRouteKey(k)] = clean;
    }
    if (Object.keys(headers).length > 0) out.headers = headers;
  }

  if (routes.cleanUrls === true) out.cleanUrls = true;
  if (routes.notFound) out.notFound = normalizePath(routes.notFound);
  return Object.keys(out).length > 0 ? out : undefined;
}

function clampRedirectStatus(status: number | undefined): number {
  return status === 302 || status === 307 || status === 308 ? status : 301;
}

/** Read a `routes` JSON file (e.g. `fractal.json`). */
export async function routesFromFile(file: string): Promise<Routes> {
  const fs = await import("node:fs/promises");
  const raw = JSON.parse(await fs.readFile(file, "utf8")) as Routes;
  return normalizeRoutes(raw) ?? {};
}

/**
 * Walk a directory and build the manifest. Node/Bun only (dynamic `node:fs`).
 * Skips dotfiles and `node_modules`.
 */
export async function manifestFromDir(
  dir: string,
  opts: {
    entry?: string;
    fallback?: string | null;
    routes?: Routes;
    skip?: (rel: string) => boolean;
  } = {},
): Promise<BuiltSite> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const files = new Map<string, Uint8Array>();
  const root = path.resolve(dir);

  async function walk(current: string, relDir: string) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      if (opts.skip?.(rel)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        const buf = await fs.readFile(full);
        files.set(rel, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      }
    }
  }

  await walk(root, "");
  if (files.size === 0) throw new Error(`no files found in ${dir}`);
  return buildManifest(files, opts);
}

export interface UploadOptions {
  /** Bearer/write token for the gateway's `PUT /blob/:hash`. */
  writeToken?: string;
  /** Custom fetch (defaults to globalThis.fetch). */
  fetch?: typeof fetch;
  /** Skip blobs that already exist on the gateway (HEAD check). Default true. */
  skipExisting?: boolean;
  /** Ask the storage network for a wider holder set than the K=3 default
   *  (`?replicas=N` on the PUT). Pin a site to every provider so any node can
   *  serve it locally. Omit for the default. */
  replicas?: number;
  /** Called after each uploaded blob. */
  onProgress?: (done: number, total: number, hash: string) => void;
  /**
   * C4: after upload, probe each blob with `GET /blob/:hash` and confirm the
   * bytes are actually readable. A blob can be "present" by metadata (HEAD 200)
   * while its storage-v2 shards are gone — the bisco.cc outage. When the probe
   * fails the blob is re-uploaded once; if it still fails the upload throws.
   * Default: false (opt-in, adds one GET per blob).
   */
  verifyReadable?: boolean;
}

export interface UploadStats {
  uploaded: number;
  skipped: number;
  bytes: number;
}

/**
 * Upload all unique blobs + the manifest to a blob gateway.
 * Idempotent: `PUT /blob/:hash` with the bytes; existing blobs are skipped.
 */
export async function uploadSite(
  site: BuiltSite,
  gatewayUrl: string,
  opts: UploadOptions = {},
): Promise<UploadStats> {
  const base = gatewayUrl.replace(/\/$/, "");
  const doFetch = opts.fetch ?? globalThis.fetch;
  const headers = (): Record<string, string> =>
    opts.writeToken ? { authorization: `Bearer ${opts.writeToken}` } : {};
  const putUrl = (hash: string): string =>
    opts.replicas && opts.replicas > 0 ? `${base}/blob/${hash}?replicas=${Math.floor(opts.replicas)}` : `${base}/blob/${hash}`;

  const all: Array<[string, Uint8Array]> = [...site.blobs.entries()].map(([h, b]) => [h, b.bytes]);
  all.push([site.manifestHash, site.manifestBytes]);

  let uploaded = 0;
  let skipped = 0;
  let bytes = 0;
  let done = 0;

  const probe = async (hash: string, data: Uint8Array): Promise<boolean> => {
    if (!opts.verifyReadable) return true;
    try {
      const r = await doFetch(`${base}/blob/${hash}`, { method: "GET" });
      if (!r.ok) return false;
      const got = new Uint8Array(await r.arrayBuffer());
      if (got.byteLength !== data.byteLength) return false;
      for (let i = 0; i < data.byteLength; i += 1) if (got[i] !== data[i]) return false;
      return true;
    } catch {
      return false;
    }
  };

  for (const [hash, data] of all) {
    if (opts.skipExisting !== false) {
      const head = await doFetch(`${base}/blob/${hash}`, { method: "HEAD" });
      if (head.ok && (await probe(hash, data))) {
        skipped++;
        done++;
        opts.onProgress?.(done, all.length, hash);
        continue;
      }
    }
    const res = await doFetch(putUrl(hash), {
      method: "PUT",
      headers: { ...headers(), "content-type": "application/octet-stream" },
      body: data as unknown as BodyInit,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`gateway PUT /blob/${hash} failed: HTTP ${res.status} ${text}`.trim());
    }
    uploaded++;
    bytes += data.byteLength;
    if (!(await probe(hash, data))) {
      throw new Error(
        `blob ${hash} uploaded but not readable back (storage shards missing?) — re-run deploy with --force to re-place it`,
      );
    }
    done++;
    opts.onProgress?.(done, all.length, hash);
  }

  return { uploaded, skipped, bytes };
}

/**
 * Upload just the blobs for a list of files (without building a manifest).
 * Kept for parity with the spec's `uploadBlobs(dir, gatewayUrl)`.
 */
export async function uploadBlobs(
  files: Map<string, Uint8Array>,
  gatewayUrl: string,
  opts: UploadOptions = {},
): Promise<UploadStats> {
  const site = buildManifest(files);
  const base = gatewayUrl.replace(/\/$/, "");
  const doFetch = opts.fetch ?? globalThis.fetch;
  const headers = (): Record<string, string> =>
    opts.writeToken ? { authorization: `Bearer ${opts.writeToken}` } : {};

  let uploaded = 0;
  let skipped = 0;
  let bytes = 0;
  const total = site.blobs.size;
  let done = 0;

  for (const [hash, blob] of site.blobs) {
    if (opts.skipExisting !== false) {
      const head = await doFetch(`${base}/blob/${hash}`, { method: "HEAD" });
      if (head.ok) {
        skipped++;
        done++;
        opts.onProgress?.(done, total, hash);
        continue;
      }
    }
    const res = await doFetch(
      opts.replicas && opts.replicas > 0
        ? `${base}/blob/${hash}?replicas=${Math.floor(opts.replicas)}`
        : `${base}/blob/${hash}`,
      {
        method: "PUT",
        headers: { ...headers(), "content-type": "application/octet-stream" },
        body: blob.bytes as unknown as BodyInit,
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`gateway PUT /blob/${hash} failed: HTTP ${res.status} ${text}`.trim());
    }
    uploaded++;
    bytes += blob.bytes.byteLength;
    done++;
    opts.onProgress?.(done, total, hash);
  }
  return { uploaded, skipped, bytes };
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return "";
}

function toSiteRecord(raw: Record<string, unknown>): SiteRecord {
  return {
    site_id: asString(raw.site_id),
    address: asString(raw.address),
    owner: asString(raw.owner),
    name: asString(raw.name),
    manifest_hash: asString(raw.manifest_hash),
    entry: asString(raw.entry),
    created_at: asString(raw.created_at),
    updated_at: asString(raw.updated_at),
    expires_at: asString(raw.expires_at),
    status: (Number(raw.status ?? 0) as 0 | 1 | 2),
  };
}

function periodsField(p: number | undefined): number {
  if (p === undefined) return 1;
  if (!Number.isInteger(p) || p < 1) return 1;
  return Math.min(p, MAX_PERIODS);
}

/** Fractal site RPC client (mirrors `zig/src/core/rpc_server/handlers/site.zig`). */
export class SiteClient {
  constructor(
    private readonly client: SierpinskiClient,
    private readonly opts: SiteClientOptions = {},
  ) {}

  private callerParams(address?: string): Record<string, unknown> {
    const addr = address ?? this.opts.address;
    return addr ? { address: addr, caller_principal: addr } : {};
  }

  /** Publish (create or update) a site pointing at a manifest hash. */
  async publish(params: SitePublishParams): Promise<SitePublishResult> {
    const addr = params.address ?? this.opts.address;
    const raw = await this.client.rpc<Record<string, unknown>>("sitePublish", {
      ...this.callerParams(addr),
      name: params.name,
      manifest_hash: params.manifestHash,
      entry: params.entry ?? DEFAULT_ENTRY,
      periods: periodsField(params.periods),
    });
    return { status: asString(raw.status), pending: raw.pending === true };
  }

  /** Renew a site for `periods` (1..12) months. */
  async renew(params: SiteRenewParams): Promise<SitePublishResult> {
    const raw = await this.client.rpc<Record<string, unknown>>("siteRenew", {
      ...this.callerParams(params.address),
      site_id: asString(params.siteId),
      periods: periodsField(params.periods),
    });
    return { status: asString(raw.status), pending: raw.pending === true };
  }

  /** Attach a custom domain (pays the domain fee, starts the DNS challenge). */
  async addDomain(params: {
    siteId: string | number | bigint;
    domain: string;
    challenge?: string;
    periods?: number;
    address?: string;
  }): Promise<SitePublishResult> {
    const raw = await this.client.rpc<Record<string, unknown>>("siteDomainAdd", {
      ...this.callerParams(params.address),
      site_id: asString(params.siteId),
      domain: params.domain,
      ...(params.challenge ? { challenge: params.challenge } : {}),
      periods: periodsField(params.periods),
    });
    return { status: asString(raw.status), pending: raw.pending === true };
  }

  /**
   * Prepare a site write for wallet signing: returns the op hash, the
   * timestamp the op encodes (`now`), and the state-op preimage to sign.
   * Pass `now` back with the write (plus the `op_*` proof fields) so the
   * node rebuilds identical op bytes. Mirrors `appPrepare`.
   */
  async prepare(params: SitePrepareParams): Promise<PreparedSiteOp> {
    const raw = await this.client.rpc<Record<string, unknown>>("sitePrepare", {
      ...params,
      ...(params.address ? { address: params.address, caller_principal: params.address } : {}),
    });
    return {
      op: asString(raw.op),
      principal: asString(raw.principal),
      opType: Number(raw.op_type ?? 0),
      opHash: asString(raw.op_hash),
      nonce: Number(raw.nonce ?? 0),
      now: Number(raw.now ?? 0),
      preimage: asString(raw.preimage),
    };
  }

  /**
   * Verify a pending custom domain's DNS TXT challenge. The node looks up
   * `_fractal.<domain>` TXT and queues the activation op when it matches
   * `fractal-verify=<challenge>`.
   */
  async verifyDomain(params: { domain: string; address?: string }): Promise<SitePublishResult> {
    const raw = await this.client.rpc<Record<string, unknown>>("siteDomainVerify", {
      ...this.callerParams(params.address),
      domain: params.domain,
    });
    return { status: asString(raw.status), pending: raw.pending === true };
  }

  /** DNS records the node's resolver sees for a name (TXT view). */
  async dnsResolve(name: string): Promise<{ name: string; txt: string[] }> {
    const raw = await this.client.rpc<Record<string, unknown>>("dnsResolve", { name });
    const txt = Array.isArray(raw.txt) ? (raw.txt as unknown[]).map((t) => asString(t)) : [];
    return { name: asString(raw.name) || name, txt };
  }

  /** Detach a custom domain. */
  async removeDomain(params: { domain: string; address?: string }): Promise<SitePublishResult> {
    const raw = await this.client.rpc<Record<string, unknown>>("siteDomainDel", {
      ...this.callerParams(params.address),
      domain: params.domain,
    });
    return { status: asString(raw.status), pending: raw.pending === true };
  }

  /** Retire (park/delete) a site owned by the caller. */
  async retire(params: {
    siteId: string | number | bigint;
    address?: string;
  }): Promise<SitePublishResult> {
    const raw = await this.client.rpc<Record<string, unknown>>("siteRetire", {
      ...this.callerParams(params.address),
      site_id: asString(params.siteId),
    });
    return { status: asString(raw.status), pending: raw.pending === true };
  }

  /** Fetch a site record by name, by id, or by its derived v3 address. */
  async get(
    ref: { name: string } | { siteId: string | number | bigint } | { address: string },
  ): Promise<SiteRecord> {
    const params =
      "name" in ref
        ? { name: ref.name }
        : "address" in ref
          ? { address: ref.address }
          : { site_id: asString(ref.siteId) };
    const raw = await this.client.rpc<Record<string, unknown>>("siteGet", params);
    return toSiteRecord(raw);
  }

  /** List sites, optionally filtered by owner address. */
  async list(params: { address?: string; offset?: number; limit?: number } = {}): Promise<{
    total: number;
    sites: SiteRecord[];
  }> {
    const raw = await this.client.rpc<Record<string, unknown>>("siteList", {
      ...(params.address ? { address: params.address } : {}),
      ...(params.offset !== undefined ? { offset: params.offset } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    });
    const sites = Array.isArray(raw.sites)
      ? (raw.sites as Record<string, unknown>[]).map(toSiteRecord)
      : [];
    return { total: Number(raw.total ?? sites.length), sites };
  }

  /** Resolve a host (`<name>.spcapp.net` or a custom domain) to a site. */
  async resolveHost(host: string): Promise<{
    found: boolean;
    siteId?: string;
    address?: string;
    status?: number;
  }> {
    const raw = await this.client.rpc<Record<string, unknown>>("resolveSite", { host });
    return {
      found: raw.found === true,
      ...(raw.found === true
        ? {
            siteId: asString(raw.site_id),
            ...(raw.address ? { address: asString(raw.address) } : {}),
            status: Number(raw.status ?? 0),
          }
        : {}),
    };
  }
}

/** The DNS TXT record name/value a domain owner publishes to prove control. */
export function domainTxtRecord(domain: string, challengeHex: string): DomainTxtRecord {
  return { name: `_fractal.${domain}`, type: "TXT", value: `fractal-verify=${challengeHex.toLowerCase()}` };
}

/** The site host suffix on the public chain (mainnet): `spcapp.net`. */
export const SITE_HOST_SUFFIX_MAINNET = "spcapp.net";
/** The site host suffix on the public test network (chain id 2): `spcapp.dev`. */
export const SITE_HOST_SUFFIX_TESTNET = "spcapp.dev";

/**
 * The site host suffix for a chain id — mirrors `SiteEngine.hostSuffixForChain`
 * on the node: the test network (chain id 2) uses `spcapp.dev`, everything else
 * (mainnet = 1, devnet, permissioned) uses `spcapp.net`.
 */
export function siteHostSuffixForChain(chainId: number | bigint): string {
  return Number(chainId) === 2 ? SITE_HOST_SUFFIX_TESTNET : SITE_HOST_SUFFIX_MAINNET;
}

/** Default public hostname for a site name. */
export function siteHost(name: string, suffix = SITE_HOST_SUFFIX_MAINNET): string {
  return `https://${name}.${suffix}`;
}

/** Validate a DNS-label site name: `[a-z0-9-]{1,63}`, no leading/trailing hyphen. */
export function isValidSiteName(name: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name);
}
