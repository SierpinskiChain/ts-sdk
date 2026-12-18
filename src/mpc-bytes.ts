/**
 * Small byte/base64 helpers shared by the MPC client, backup and WebAuthn
 * modules. Browser- and Bun-safe: only `btoa`/`atob` and WebCrypto are used.
 */
import { mpcFail } from "./mpc-types.js";

export function randomBytes(n: number): Uint8Array {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== "function") {
    mpcFail("BACKEND_UNAVAILABLE", "WebCrypto is required for MPC");
  }
  return c.getRandomValues(new Uint8Array(n));
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function base64ToBytes(value: string): Uint8Array {
  let s: string;
  try {
    s = atob(value);
  } catch {
    mpcFail("INVALID_ENVELOPE", "value is not valid base64");
  }
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Copy into a plain `ArrayBuffer`-backed view for WebCrypto `BufferSource`. */
export function own(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export const UTF8 = new TextEncoder();
