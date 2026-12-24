import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex } from "@noble/hashes/utils";
import {
  SiteClient,
  addressToPrincipal,
  buildManifest,
  contentTypeFor,
  domainTxtRecord,
  hashBytes,
  isV3SpAddress,
  isValidSiteName,
  manifestFromDir,
  normalizeRoutes,
  siteAddress,
  siteAddressFromPrincipal,
  siteHost,
  SITE_HOST_SUFFIX_MAINNET,
  SITE_HOST_SUFFIX_TESTNET,
  siteHostSuffixForChain,
  sitePathFor,
  uploadBlobs,
  uploadSite,
} from "./site.js";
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

const enc = (s: string) => new TextEncoder().encode(s);

describe("site helpers", () => {
  test("hashBytes matches noble blake3", () => {
    expect(hashBytes(enc("hello"))).toBe(bytesToHex(blake3(enc("hello"))));
  });

  test("contentTypeFor covers common types and defaults", () => {
    expect(contentTypeFor("/index.html")).toBe("text/html; charset=utf-8");
    expect(contentTypeFor("/assets/app.abc.js")).toBe("text/javascript; charset=utf-8");
    expect(contentTypeFor("/assets/app.abc.css")).toBe("text/css; charset=utf-8");
    expect(contentTypeFor("/x.wasm")).toBe("application/wasm");
    expect(contentTypeFor("/noext")).toBe("application/octet-stream");
    expect(contentTypeFor("/img.png?x=1")).toBe("image/png");
  });

  test("sitePathFor normalizes separators and segments", () => {
    expect(sitePathFor("index.html")).toBe("/index.html");
    expect(sitePathFor("assets\\app.js")).toBe("/assets/app.js");
    expect(sitePathFor("./a/./b.txt")).toBe("/a/b.txt");
  });

  test("isValidSiteName enforces the DNS label rules", () => {
    expect(isValidSiteName("myapp")).toBe(true);
    expect(isValidSiteName("my-app-2")).toBe(true);
    expect(isValidSiteName("-bad")).toBe(false);
    expect(isValidSiteName("bad-")).toBe(false);
    expect(isValidSiteName("BAD")).toBe(false);
    expect(isValidSiteName("")).toBe(false);
    expect(isValidSiteName("a".repeat(64))).toBe(false);
  });

  test("siteHost builds the spcapp.net URL", () => {
    expect(siteHost("myapp")).toBe("https://myapp.spcapp.net");
  });

  test("siteHostSuffixForChain: testnet (2) uses spcapp.dev, mainnet (1) spcapp.net", () => {
    expect(siteHostSuffixForChain(2)).toBe(SITE_HOST_SUFFIX_TESTNET);
    expect(siteHostSuffixForChain(2n)).toBe("spcapp.dev");
    expect(siteHostSuffixForChain(1)).toBe(SITE_HOST_SUFFIX_MAINNET);
    expect(siteHostSuffixForChain(1n)).toBe("spcapp.net");
    expect(siteHostSuffixForChain(3)).toBe("spcapp.net");
    expect(siteHost("myapp", siteHostSuffixForChain(2))).toBe("https://myapp.spcapp.dev");
  });

  test("siteAddressFromPrincipal matches the node KAT (owner 7, myapp)", () => {
    const addr = siteAddressFromPrincipal(7n, "myapp");
    expect(addr).toBe("8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp");
    expect(addr.length).toBe(47);
    expect(isV3SpAddress(addr)).toBe(true);
    expect(isV3SpAddress("not-an-address")).toBe(false);
    // Scoped by both owner and name.
    expect(siteAddressFromPrincipal(7n, "other")).not.toBe(addr);
    expect(siteAddressFromPrincipal(8n, "myapp")).not.toBe(addr);
  });

  test("addressToPrincipal is the v3 address→u64 mapping and inverts via the derivation", () => {
    const principal = addressToPrincipal("8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp");
    expect(typeof principal).toBe("bigint");
    // Deterministic and within u64.
    expect(principal >= 0n && principal < 1n << 64n).toBe(true);
    expect(addressToPrincipal("8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp")).toBe(principal);
    expect(() => addressToPrincipal("nope")).toThrow(/invalid v3/);
    // siteAddress(ownerAddr, name) = siteAddressFromPrincipal(principal, name).
    const owner = "8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp";
    expect(siteAddress(owner, "myapp")).toBe(siteAddressFromPrincipal(principal, "myapp"));
  });
});

describe("buildManifest", () => {
  test("hashes files, dedupes blobs and sets the SPA fallback", () => {
    const files = new Map<string, Uint8Array>([
      ["index.html", enc("<html>")],
      ["assets/app.js", enc("console.log('x')")],
      ["assets/copy.js", enc("console.log('x')")], // same bytes → same blob
    ]);
    const site = buildManifest(files);
    expect(site.manifest.v).toBe(1);
    expect(site.manifest.entry).toBe("/index.html");
    expect(site.manifest.fallback).toBe("/index.html");
    expect(site.manifest.files["/index.html"]).toEqual({
      h: hashBytes(enc("<html>")),
      len: 6,
      ct: "text/html; charset=utf-8",
    });
    // Unique blobs: index + one shared script = 2 (not 3).
    expect(site.blobs.size).toBe(2);
    expect(site.manifestHash).toBe(bytesToHex(blake3(site.manifestBytes)));
  });

  test("manifest is deterministic regardless of insertion order", () => {
    const a = buildManifest(
      new Map([
        ["b.txt", enc("b")],
        ["a.txt", enc("a")],
      ]),
    );
    const b = buildManifest(
      new Map([
        ["a.txt", enc("a")],
        ["b.txt", enc("b")],
      ]),
    );
    expect(a.manifestHash).toBe(b.manifestHash);
  });

  test("routes are normalized, stored in the manifest and change the hash", () => {
    const files = new Map([["index.html", enc("<html>")]]);
    const plain = buildManifest(files);
    const withRoutes = buildManifest(files, {
      routes: {
        redirects: { "old": "about.html", "/blog/*": { to: "/docs/*", status: 302 } },
        rewrites: { "/pricing": "about.html" },
        headers: { "/assets/*": { "X-Foo": "Bar" } },
        cleanUrls: true,
        notFound: "404.html",
      },
    });
    expect(withRoutes.manifest.routes).toEqual({
      redirects: { "/old": "/about.html", "/blog/*": { to: "/docs/*", status: 302 } },
      rewrites: { "/pricing": "/about.html" },
      headers: { "/assets/*": { "x-foo": "Bar" } },
      cleanUrls: true,
      notFound: "/404.html",
    });
    // routes live in the manifest → the manifest hash changes.
    expect(withRoutes.manifestHash).not.toBe(plain.manifestHash);
    // No routes → no `routes` key at all.
    expect(plain.manifest.routes).toBeUndefined();
    expect(withRoutes.manifestBytes.byteLength).toBeGreaterThan(plain.manifestBytes.byteLength);
  });

  test("normalizeRoutes drops empty sections and keeps valid statuses", () => {
    expect(normalizeRoutes(undefined)).toBeUndefined();
    expect(normalizeRoutes({})).toBeUndefined();
    expect(normalizeRoutes({ redirects: {} })).toBeUndefined();
    expect(
      normalizeRoutes({ redirects: { "/a": { to: "/b", status: 999 } } }),
    ).toEqual({ redirects: { "/a": { status: 301, to: "/b" } } });
    expect(normalizeRoutes({ redirects: { "/a": { to: "/b", status: 308 } } })).toEqual({
      redirects: { "/a": { status: 308, to: "/b" } },
    });
    // External redirect targets are left untouched.
    expect(normalizeRoutes({ redirects: { "/x": "https://example.com/y" } })).toEqual({
      redirects: { "/x": "https://example.com/y" },
    });
    expect(normalizeRoutes({ cleanUrls: false })).toBeUndefined();
  });

  test("custom entry/fallback are respected", () => {
    const site = buildManifest(
      new Map([
        ["home.html", enc("<h1>hi</h1>")],
        ["404.html", enc("nope")],
      ]),
      { entry: "/home.html", fallback: "/404.html" },
    );
    expect(site.manifest.entry).toBe("/home.html");
    expect(site.manifest.fallback).toBe("/404.html");
  });

  test("no index yields no fallback", () => {
    const site = buildManifest(new Map([["about.html", enc("about")]]));
    expect(site.manifest.fallback).toBeUndefined();
  });
});

describe("manifestFromDir", () => {
  test("walks a directory, skipping dotfiles and node_modules", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fractal-site-"));
    mkdirSync(join(dir, "assets"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<html></html>");
    writeFileSync(join(dir, "assets", "app.js"), "1");
    writeFileSync(join(dir, ".env"), "SECRET=1");
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "0");

    const site = await manifestFromDir(dir);
    expect(Object.keys(site.manifest.files).sort()).toEqual(["/assets/app.js", "/index.html"]);
    expect(site.manifest.files["/index.html"].len).toBe("<html></html>".length);
  });

  test("empty directory throws", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fractal-empty-"));
    await expect(manifestFromDir(dir)).rejects.toThrow(/no files/);
  });
});

describe("upload", () => {
  function makeGateway() {
    const blobs = new Map<string, Uint8Array>();
    const calls: Array<{ method: string; url: string; auth?: string }> = [];
    const doFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      calls.push({ method, url, auth: headers.get("authorization") ?? undefined });
      const path = new URL(url).pathname;
      const m = path.match(/\/(blob|manifest)\/([0-9a-f]+)$/);
      if (!m) return new Response("not found", { status: 404 });
      const hash = m[2];
      if (method === "HEAD") return new Response(null, { status: blobs.has(hash) ? 200 : 404 });
      if (method === "PUT") {
        const body = init?.body as unknown as Uint8Array;
        blobs.set(hash, new Uint8Array(body));
        return Response.json({ hash, len: body.byteLength }, { status: 201 });
      }
      const existing = blobs.get(hash);
      return existing ? new Response(existing as unknown as BodyInit) : new Response("nope", { status: 404 });
    };
    return { blobs, calls, doFetch: doFetch as unknown as typeof fetch };
  }

  test("uploadSite skips existing blobs and uploads the manifest", async () => {
    const site = buildManifest(
      new Map([
        ["index.html", enc("<html>")],
        ["assets/app.js", enc("js")],
      ]),
    );
    const gw = makeGateway();

    const first = await uploadSite(site, "https://gw.test/", { fetch: gw.doFetch });
    expect(first.uploaded).toBe(3); // 2 blobs + manifest
    expect(first.skipped).toBe(0);
    expect(gw.blobs.size).toBe(3);

    // Second deploy: everything is already present → all skipped.
    const second = await uploadSite(site, "https://gw.test", { fetch: gw.doFetch });
    expect(second.uploaded).toBe(0);
    expect(second.skipped).toBe(3);
  });

  test("uploadSite forwards a replica override as ?replicas=N", async () => {
    const site = buildManifest(new Map([["index.html", enc("<html>")]]));
    const gw = makeGateway();
    await uploadSite(site, "https://gw.test", { fetch: gw.doFetch, replicas: 13 });
    const puts = gw.calls.filter((c) => c.method === "PUT");
    expect(puts.length).toBe(2);
    expect(puts.every((c) => c.url.endsWith("?replicas=13"))).toBe(true);
    // No override → a plain URL.
    const gw2 = makeGateway();
    await uploadSite(site, "https://gw.test", { fetch: gw2.doFetch });
    expect(gw2.calls.filter((c) => c.method === "PUT").every((c) => !c.url.includes("replicas"))).toBe(true);
  });

  test("uploadSite sends the write token and encodes the manifest bytes", async () => {
    const site = buildManifest(new Map([["index.html", enc("<html>")]]));
    const gw = makeGateway();
    await uploadSite(site, "https://gw.test", { fetch: gw.doFetch, writeToken: "tok" });

    const puts = gw.calls.filter((c) => c.method === "PUT");
    expect(puts.length).toBe(2);
    expect(puts.every((c) => c.auth === "Bearer tok")).toBe(true);
    const manifestBlob = gw.blobs.get(site.manifestHash)!;
    expect(new TextDecoder().decode(manifestBlob)).toBe(
      new TextDecoder().decode(site.manifestBytes),
    );
  });

  test("uploadSite reports gateway failures", async () => {
    const site = buildManifest(new Map([["index.html", enc("<html>")]]));
    const doFetch = (async () => new Response("denied", { status: 401 })) as unknown as typeof fetch;
    await expect(
      uploadSite(site, "https://gw.test", { fetch: doFetch, skipExisting: false }),
    ).rejects.toThrow(/HTTP 401/);
  });

  test("uploadBlobs uploads only the file blobs", async () => {
    const gw = makeGateway();
    const stats = await uploadBlobs(
      new Map([
        ["a.txt", enc("a")],
        ["b.txt", enc("b")],
      ]),
      "https://gw.test",
      { fetch: gw.doFetch },
    );
    expect(stats.uploaded).toBe(2);
    expect(gw.blobs.size).toBe(2);
  });
});

describe("SiteClient", () => {
  test("publish sends the node's wire shape with caller principal", async () => {
    const { client, calls } = fakeClient(() => ({ status: "ok", pending: true }));
    const sites = new SiteClient(client);
    const res = await sites.publish({
      name: "myapp",
      manifestHash: "ab".repeat(32),
      address: "2zDGnzwBeJdccJDQyRfPRZ.sp",
      periods: 12,
    });
    expect(calls[0]).toEqual({
      method: "sitePublish",
      params: {
        address: "2zDGnzwBeJdccJDQyRfPRZ.sp",
        caller_principal: "2zDGnzwBeJdccJDQyRfPRZ.sp",
        name: "myapp",
        manifest_hash: "ab".repeat(32),
        entry: "/index.html",
        periods: 12,
      },
    });
    expect(res).toEqual({ status: "ok", pending: true });
  });

  test("periods clamp to 1..12 and default to 1", async () => {
    const { client, calls } = fakeClient(() => ({ status: "ok", pending: true }));
    const sites = new SiteClient(client);
    await sites.publish({ name: "a", manifestHash: "00".repeat(32), periods: 99 });
    await sites.publish({ name: "b", manifestHash: "00".repeat(32) });
    await sites.publish({ name: "c", manifestHash: "00".repeat(32), periods: 0 });
    expect(calls.map((c) => c.params.periods)).toEqual([12, 1, 1]);
  });

  test("SiteClientOptions.address is the default caller", async () => {
    const { client, calls } = fakeClient(() => ({ status: "ok", pending: true }));
    const sites = new SiteClient(client, { address: "owner.sp" });
    await sites.retire({ siteId: 7 });
    expect(calls[0].params).toEqual({
      address: "owner.sp",
      caller_principal: "owner.sp",
      site_id: "7",
    });
  });

  test("renew, addDomain, removeDomain send the right params", async () => {
    const { client, calls } = fakeClient(() => ({ status: "ok", pending: true }));
    const sites = new SiteClient(client);
    await sites.renew({ siteId: 1n, address: "o.sp", periods: 3 });
    await sites.addDomain({ siteId: 1, domain: "app.example.com", address: "o.sp", challenge: "aa".repeat(16) });
    await sites.removeDomain({ domain: "app.example.com", address: "o.sp" });
    expect(calls[0]).toEqual({
      method: "siteRenew",
      params: { address: "o.sp", caller_principal: "o.sp", site_id: "1", periods: 3 },
    });
    expect(calls[1].method).toBe("siteDomainAdd");
    expect(calls[1].params.domain).toBe("app.example.com");
    expect(calls[1].params.challenge).toBe("aa".repeat(16));
    expect(calls[2]).toEqual({
      method: "siteDomainDel",
      params: { address: "o.sp", caller_principal: "o.sp", domain: "app.example.com" },
    });
  });

  test("get parses a SiteRecord, including the derived address", async () => {
    const { client, calls } = fakeClient(() => ({
      site_id: "42",
      address: "8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp",
      owner: "18446744073709551615",
      name: "myapp",
      manifest_hash: "cd".repeat(32),
      entry: "/index.html",
      created_at: "1",
      updated_at: "2",
      expires_at: "3",
      status: 0,
    }));
    const site = await new SiteClient(client).get({ name: "myapp" });
    expect(calls[0]).toEqual({ method: "siteGet", params: { name: "myapp" } });
    expect(site.site_id).toBe("42");
    expect(site.address).toBe("8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp");
    expect(site.owner).toBe("18446744073709551615");
    expect(site.status).toBe(0);
  });

  test("get can look up by derived site address", async () => {
    const { client, calls } = fakeClient(() => ({ site_id: "42", address: "x.sp", status: 0 }));
    await new SiteClient(client).get({ address: "8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp" });
    expect(calls[0]).toEqual({
      method: "siteGet",
      params: { address: "8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp" },
    });
  });

  test("get by id sends site_id as a string", async () => {
    const { client, calls } = fakeClient(() => ({ site_id: "42", status: 0 }));
    await new SiteClient(client).get({ siteId: 42n });
    expect(calls[0].params).toEqual({ site_id: "42" });
  });

  test("list returns parsed records and total", async () => {
    const { client, calls } = fakeClient(() => ({
      total: 1,
      sites: [{ site_id: "1", name: "a", status: 0 }],
    }));
    const res = await new SiteClient(client).list({ address: "o.sp", offset: 0, limit: 10 });
    expect(calls[0]).toEqual({
      method: "siteList",
      params: { address: "o.sp", offset: 0, limit: 10 },
    });
    expect(res.total).toBe(1);
    expect(res.sites[0].name).toBe("a");
  });

  test("resolveHost reports found and not-found shapes", async () => {
    const { client } = fakeClient((method, params) => {
      if (params.host === "myapp.spcapp.net") {
        return { found: true, site_id: 9, address: "8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp", status: 0 };
      }
      return { found: false };
    });
    const sites = new SiteClient(client);
    expect(await sites.resolveHost("myapp.spcapp.net")).toEqual({
      found: true,
      siteId: "9",
      address: "8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp",
      status: 0,
    });
    expect(await sites.resolveHost("nope.spcapp.net")).toEqual({ found: false });
  });

  test("verifyDomain sends siteDomainVerify with the caller principal", async () => {
    const { client, calls } = fakeClient(() => ({ status: "ok", pending: true }));
    const sites = new SiteClient(client, { address: "owner.sp" });
    const res = await sites.verifyDomain({ domain: "app.example.com" });
    expect(res).toEqual({ status: "ok", pending: true });
    expect(calls[0]).toEqual({
      method: "siteDomainVerify",
      params: { address: "owner.sp", caller_principal: "owner.sp", domain: "app.example.com" },
    });
  });

  test("dnsResolve returns the node's TXT view", async () => {
    const { client, calls } = fakeClient(() => ({
      name: "_fractal.app.example.com",
      txt: ["fractal-verify=5a5a"],
    }));
    const res = await new SiteClient(client).dnsResolve("_fractal.app.example.com");
    expect(calls[0]).toEqual({ method: "dnsResolve", params: { name: "_fractal.app.example.com" } });
    expect(res).toEqual({ name: "_fractal.app.example.com", txt: ["fractal-verify=5a5a"] });
  });

  test("domainTxtRecord builds the TXT name/value", () => {
    expect(domainTxtRecord("app.example.com", "5A5A")).toEqual({
      name: "_fractal.app.example.com",
      type: "TXT",
      value: "fractal-verify=5a5a",
    });
  });
});
