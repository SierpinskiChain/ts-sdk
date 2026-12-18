/**
 * WASM bytecode helpers for the contract client.
 *
 * Contracts are deployed as bytecode, never as source. These helpers accept
 * the common inputs a build pipeline produces and perform the same BLAKE3 hash
 * the node reports from `getContract`.
 */
import { blake3 } from "@noble/hashes/blake3";
import type { ContractWasmInput } from "./contract-types.js";

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d]; // "\0asm"

function base64ToBytes(value: string): Uint8Array {
  const decoded = atob(value);
  const out = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) out[i] = decoded.charCodeAt(i);
  return out;
}

function hexToBytes(value: string): Uint8Array {
  const hex = value.startsWith("0x") ? value.slice(2) : value;
  if (hex.length % 2 !== 0) throw new Error("WASM hex must have an even length");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error("WASM hex contains a non-hex character");
    out[i] = byte;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function asBytes(value: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof value !== "string") {
    return value instanceof Uint8Array ? value : new Uint8Array(value);
  }
  const trimmed = value.trim();
  if (trimmed.startsWith("data:")) {
    const comma = trimmed.indexOf(",");
    if (comma < 0) throw new Error("invalid data URL for WASM bytecode");
    return base64ToBytes(trimmed.slice(comma + 1));
  }
  if (trimmed.startsWith("0x")) return hexToBytes(trimmed);
  return base64ToBytes(trimmed);
}

/** Decode and validate a WASM binary. Throws if the `\0asm` magic is missing. */
export function toWasmBytes(input: ContractWasmInput): Uint8Array {
  const bytes = asBytes(input);
  if (bytes.length < WASM_MAGIC.length) {
    throw new Error("not a WASM binary: missing \\0asm magic");
  }
  for (let i = 0; i < WASM_MAGIC.length; i++) {
    if (bytes[i] !== WASM_MAGIC[i]) {
      throw new Error("not a WASM binary: missing \\0asm magic");
    }
  }
  return bytes;
}

/** Base64-encode WASM bytecode for the `deployContract` RPC. */
export function wasmToBase64(input: ContractWasmInput): string {
  const bytes = toWasmBytes(input);
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}

/** BLAKE3 hash of WASM bytecode, matching `getContract().bytecode_hash`. */
export function contractCodeHash(input: ContractWasmInput): string {
  return bytesToHex(blake3(toWasmBytes(input)));
}
