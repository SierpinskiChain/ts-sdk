/**
 * Signed transaction format, matching the Zig wallet SignedTx struct.
 * All hex strings are lowercase.
 */
import { sign, toPublicKeyBytes, verify, pubkeyToAddressV1, pubkeyToAddressV2 } from "./wallet-slip0010.js";
import type { HdKey } from "./wallet-slip0010.js";
import { addressV3 } from "./wallet-pq.js";
import {
  SIG_VERSION_LEGACY,
  SIG_VERSION_V2,
  callerAuthPreimage,
  callerAuthSigningBytesLegacy,
  transferPreimage,
} from "./domain.js";
import type { SigVersion } from "./domain.js";

export interface SignedTx {
  /** Sender .sp address */
  from: string;
  /** Recipient .sp address */
  to: string;
  /** Transfer amount in micro-SPC */
  amount: bigint;
  /** Monotonically increasing nonce (per sender) */
  nonce: bigint;
  /** 64-byte ed25519 signature, lowercase hex */
  signature: string;
  /** 32-byte sender public key, lowercase hex */
  pubkey: string;
  /** Signature domain version: 1 legacy, 2 chain-bound, 3 hybrid PQ, 4 PQ-only. */
  sig_version?: 1 | 2 | 3 | 4;
  /** Address-registry algorithm ID for v3/v4 PQ envelopes (2–5). */
  alg?: number;
}

export interface SignOptions {
  /** Chain id bound into v2 preimages. Defaults to 0 (devnet). */
  chainId?: bigint;
  /** Signature domain version. Defaults to 1 (legacy) for compatibility. */
  version?: SigVersion;
}

/** The legacy (v1) bytes that are signed: from(15) + to(15) + amount(8 LE) + nonce(8 LE) */
export function signingBytes(from: string, to: string, amount: bigint, nonce: bigint): Uint8Array {
  const buf = new Uint8Array(46);
  const enc = new TextEncoder();
  buf.set(enc.encode(from.slice(0, 15)), 0);
  buf.set(enc.encode(to.slice(0, 15)), 15);
  const view = new DataView(buf.buffer);
  view.setBigUint64(30, amount, true /* little-endian */);
  view.setBigUint64(38, nonce, true /* little-endian */);
  return buf;
}

/** The v2 (chain-id domain-separated) bytes that are signed. */
export function signingBytesV2(
  chainId: bigint,
  from: string,
  to: string,
  amount: bigint,
  nonce: bigint,
): Uint8Array {
  return transferPreimage(chainId, from, to, amount, nonce);
}

/** Sign a transfer and return a SignedTx. */
export function signTransaction(
  key: HdKey,
  from: string,
  to: string,
  amount: bigint,
  nonce: bigint,
  opts: SignOptions = {},
): SignedTx {
  const version = opts.version ?? SIG_VERSION_LEGACY;
  const msg =
    version === SIG_VERSION_V2
      ? signingBytesV2(opts.chainId ?? 0n, from, to, amount, nonce)
      : signingBytes(from, to, amount, nonce);
  const sig = sign(key, msg);
  const pub = toPublicKeyBytes(key);
  const tx: SignedTx = {
    from,
    to,
    amount,
    nonce,
    signature: toHex(sig),
    pubkey: toHex(pub),
  };
  if (version === SIG_VERSION_V2) tx.sig_version = SIG_VERSION_V2;
  return tx;
}

/** True when `pub` derives the `.sp` address `addr` (v1, v2 or v3). */
function pubkeyOwnsAddress(pub: Uint8Array, addr: string, alg?: number): boolean {
  const norm = addr.endsWith(".sp") ? addr : `${addr}.sp`;
  const body = norm.slice(0, -3);
  if (body.length === 44) {
    if (alg === undefined) return false;
    return addressV3(alg, pub) === norm;
  }
  return pubkeyToAddressV1(pub) === norm || pubkeyToAddressV2(pub) === norm;
}

/** Verify a SignedTx signature. Returns true if valid. */
export function verifyTransaction(tx: SignedTx, opts: { chainId?: bigint } = {}): boolean {
  try {
    const sig = fromHex(tx.signature);
    const pub = fromHex(tx.pubkey);
    // The signing key must control the debit address. Without this, anyone can
    // produce a valid signature over a different key while naming a victim as
    // `from` (the node's set of accepted signers is otherwise unrelated).
    if (!pubkeyOwnsAddress(pub, tx.from, tx.alg)) return false;
    const msg =
      tx.sig_version === SIG_VERSION_V2
        ? signingBytesV2(opts.chainId ?? 0n, tx.from, tx.to, tx.amount, tx.nonce)
        : signingBytes(tx.from, tx.to, tx.amount, tx.nonce);
    return verify(sig, msg, pub);
  } catch {
    return false;
  }
}

export interface SignedCallerAuth {
  caller_pubkey: string;
  caller_signature: string;
  caller_ts_ms: number;
  caller_nonce: number;
  /** Signature domain version the node must verify against. */
  caller_sig_version: SigVersion;
}

/**
 * Sign an authenticated RPC caller (see `RpcServer.verifySignedCallerAuth`).
 * Defaults to v2; pass `{ version: 1 }` during the migration window.
 */
export function signCallerAuth(
  key: HdKey,
  method: string,
  principal: bigint,
  nonce: number,
  opts: SignOptions & { timestampMs?: number } = {},
): SignedCallerAuth {
  const ts = opts.timestampMs ?? Date.now();
  const version = opts.version ?? SIG_VERSION_V2;
  const msg =
    version === SIG_VERSION_V2
      ? callerAuthPreimage(opts.chainId ?? 0n, method, principal, ts, BigInt(nonce))
      : callerAuthSigningBytesLegacy(method, principal, ts, BigInt(nonce));
  const sig = sign(key, msg);
  return {
    caller_pubkey: toHex(toPublicKeyBytes(key)),
    caller_signature: toHex(sig),
    caller_ts_ms: ts,
    caller_nonce: nonce,
    caller_sig_version: version,
  };
}

// ── Hex helpers ───────────────────────────────────────────────────────────────

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error("invalid hex string");
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

// ── Contract call signing ──────────────────────────────────────────────────

export interface SignedContractCall {
  caller_pubkey: string;
  caller_signature: string;
  caller_ts_ms: number;
  caller_nonce: number;
}

/** Build the signing message string:
 *  `spc-contract-call-v1|{chain_id}|{contract_sp}|{method}|{args}|{ts}|{nonce}`.
 *  The chain id is bound so a signature from one chain cannot authorise the
 *  same call on another (P24-T19). */
export function contractCallSigningMessage(
  contractSp: string,
  method: string,
  args: string,
  timestampMs: number,
  nonce: number,
  chainId: number | bigint,
): string {
  return (
    "spc-contract-call-v1|" +
    String(chainId) +
    "|" +
    contractSp +
    "|" +
    method +
    "|" +
    args +
    "|" +
    timestampMs +
    "|" +
    nonce
  );
}

/** Sign a contract call with an HdKey. Returns the auth params to attach to the RPC request. */
export function signContractCall(
  key: HdKey,
  contractSp: string,
  method: string,
  args: string,
  nonce: number,
  chainId: number | bigint,
): SignedContractCall {
  const ts = Date.now();
  const msg = contractCallSigningMessage(contractSp, method, args, ts, nonce, chainId);
  const sig = sign(key, new TextEncoder().encode(msg));
  const pub = toPublicKeyBytes(key);
  return {
    caller_pubkey: toHex(pub),
    caller_signature: toHex(sig),
    caller_ts_ms: ts,
    caller_nonce: nonce,
  };
}

/**
 * Sign a contract call using a string signing function (e.g. TriWallet signMessage).
 * The signFn receives the message string and returns a hex-encoded signature.
 */
export async function signContractCallWithWallet(
  signFn: (message: string) => Promise<string>,
  pubkeyHex: string,
  contractSp: string,
  method: string,
  args: string,
  nonce: number,
  chainId: number | bigint,
): Promise<SignedContractCall> {
  const ts = Date.now();
  const msg = contractCallSigningMessage(contractSp, method, args, ts, nonce, chainId);
  const sigHex = await signFn(msg);
  return {
    caller_pubkey: pubkeyHex,
    caller_signature: sigHex.startsWith("0x") ? sigHex.slice(2) : sigHex,
    caller_ts_ms: ts,
    caller_nonce: nonce,
  };
}

// ── MPC (threshold) signing ──────────────────────────────────────────────────

/**
 * Sign a transfer with an MPC signer. Returns the same `SignedTx` shape as the
 * single-key path, so node submission and callers are unchanged.
 */
export async function signTransactionWithMpc(
  signer: import("./wallet-frost.js").MpcSigner,
  from: string,
  to: string,
  amount: bigint,
  nonce: bigint,
): Promise<SignedTx> {
  return signer.signTransaction(from, to, amount, nonce);
}

/**
 * Sign a contract call with an MPC signer. The aggregate is a standard Ed25519
 * signature over the same `contract|method|args|ts|nonce` bytes the node
 * verifies for `callContract`.
 */
export async function signContractCallWithMpc(
  signer: import("./wallet-frost.js").MpcSigner,
  contractSp: string,
  method: string,
  args: string,
  nonce: number,
  chainId: number | bigint,
): Promise<SignedContractCall> {
  return signer.signContractCall(contractSp, method, args, nonce, chainId);
}
