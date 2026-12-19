#!/usr/bin/env bun
/**
 * Deploy the demo dApp contracts with **v3** addresses.
 *
 * Contract addresses are deterministic:
 *
 *   Base58(Blake3("sierpinski-address-v3" ‖ alg ‖ u16le(len(pk)) ‖ pk
 *                  ‖ u16le(len(salt)) ‖ salt)[0..32]) padded to 44 + ".sp"
 *
 * with `alg = 1` (Ed25519) and `salt = contract name`, matching
 * `address.pubkeyToContractAddress` in the node.
 *
 * The deployer is derived from a 16-byte demo entropy:
 *
 *   SPC_DEPLOYER_ENTROPY  32 hex chars (default: 01 × 16, the public dev key)
 *
 * or from a mnemonic file (a bare phrase, or a `wallet:` line as used by
 * `.sp1_pass`):
 *
 *   SPC_DEPLOYER_MNEMONIC_FILE=.sp1_pass
 *
 * The same key derives the v3 caller address (hybrid alg 4), the Ed25519 key
 * the node hashes into each contract address, and the caller-auth signatures.
 *
 * Usage:
 *   # dry-run: derive and print the addresses, do not touch a node
 *   bun sdk/ts/scripts/deploy-contracts-v3.ts --app mymesra
 *
 *   # write the generated manifest into the dApp
 *   bun sdk/ts/scripts/deploy-contracts-v3.ts --app mymesra --write
 *
 *   # deploy to a node (the deployer principal needs DEPLOY_CONTRACT)
 *   SIERPINSKI_AUTH_TOKEN=... bun sdk/ts/scripts/deploy-contracts-v3.ts --app mymesra \
 *     --publish --node http://127.0.0.1:40406 --write
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { blake3 } from "@noble/hashes/blake3";
import { callerAuthPreimageV3 } from "../src/domain.js";
import { HdWallet } from "../src/wallet-core.js";
import {
  PQ_ALG,
  contractAddressV3,
  derivePqKey,
  pqSign,
} from "../src/wallet-pq.js";
import { sign, toPublicKeyBytes, type HdKey } from "../src/wallet-slip0010.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

type App = "mymesra" | "banking";

interface ContractSpec {
  /** Deployment salt == contract name. */
  name: string;
  /** Optional on-chain token metadata (banking tokens). */
  token?: { symbol: string; decimals: number; maxSupply: number; kind: string };
  /** Optional KV init written after deploy (key → value). */
  init?: { key: string; value: string };
}

const MYSESRA: ContractSpec[] = [
  { name: "role_registry", init: { key: "rr_init", value: "" } },
  { name: "audit_emitter" },
  { name: "fee_schedule", init: { key: "fs_init", value: "" } },
  { name: "asset_registry", init: { key: "ar_init", value: "" } },
  { name: "certificate_nft", init: { key: "cnft_init", value: "" } },
  { name: "payment_escrow", init: { key: "pe_init", value: "" } },
  { name: "multisig_governor", init: { key: "msg_init", value: "" } },
  { name: "surveyor_pool", init: { key: "sp_init", value: "" } },
  { name: "dispute_resolution", init: { key: "dr_init", value: "" } },
];

const BANKING: ContractSpec[] = [
  { name: "myrt", token: { symbol: "MYRT", decimals: 6, maxSupply: 1_000_000_000_000, kind: "stable_coin" } },
  { name: "augr", token: { symbol: "AUGR", decimals: 6, maxSupply: 1_000_000_000_000, kind: "gold_backed" } },
  { name: "savings_account" },
  { name: "lending_pool" },
  { name: "treasury_dao" },
  { name: "skr" },
];

const APPS: Record<App, { specs: ContractSpec[]; artifacts: string; manifest: string }> = {
  mymesra: {
    specs: MYSESRA,
    artifacts: resolve(ROOT, "apps/mymesra/contracts/artifacts"),
    manifest: resolve(ROOT, "apps/mymesra/dapp/lib/contract-addresses.ts"),
  },
  banking: {
    specs: BANKING,
    artifacts: resolve(ROOT, "apps/banking/contracts/artifacts"),
    manifest: resolve(ROOT, "apps/banking/dapp/lib/contract-addresses.ts"),
  },
};

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * Refuse to publish artifacts that are older than their Zig sources. The
 * deploy script reads `contracts/artifacts/*.wasm` as-is; without this guard a
 * publish can silently ship (and deploy) bytecode from before the last edit.
 */
function assertArtifactsFresh(app: App, specs: ContractSpec[]): void {
  const sourcesDir = resolve(ROOT, `apps/${app}/contracts/src`);
  const newestSource = readdirSync(sourcesDir)
    .filter((f) => f.endsWith(".zig"))
    .reduce((m, f) => Math.max(m, statSync(resolve(sourcesDir, f)).mtimeMs), 0);
  const libs = [resolve(ROOT, "apps/lib/src1155.zig"), resolve(ROOT, "apps/lib/src721.zig")]
    .filter(existsSync)
    .reduce((m, f) => Math.max(m, statSync(f).mtimeMs), 0);

  for (const spec of specs) {
    const artifact = resolve(APPS[app].artifacts, `${spec.name}.wasm`);
    if (!existsSync(artifact)) {
      throw new Error(
        `missing artifact ${spec.name}.wasm — run \`bash apps/${app}/contracts/build.sh\``
      );
    }
    const artifactMs = statSync(artifact).mtimeMs;
    const usesLib = spec.name === "certificate_nft" || spec.name === "ship_nft";
    if (newestSource > artifactMs || (usesLib && libs > artifactMs)) {
      throw new Error(
        `stale artifact ${spec.name}.wasm (Zig source is newer) — run \`bash apps/${app}/contracts/build.sh\``
      );
    }
  }
}

function parseArgs(argv: string[]) {
  const out = { app: "mymesra" as App, write: false, publish: false, node: "", token: "", only: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--app") out.app = argv[++i] as App;
    else if (a === "--write") out.write = true;
    else if (a === "--publish") out.publish = true;
    else if (a === "--node") out.node = argv[++i];
    else if (a === "--token") out.token = argv[++i];
    else if (a === "--only") out.only = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log("bun sdk/ts/scripts/deploy-contracts-v3.ts --app <mymesra|banking> [--write] [--publish --node URL] [--only name]");
      process.exit(0);
    } else throw new Error(`unknown option: ${a}`);
  }
  if (!(out.app in APPS)) throw new Error(`--app must be mymesra or banking`);
  out.token ||= process.env.SIERPINSKI_AUTH_TOKEN ?? process.env.SPC_RPC_TOKEN ?? "";
  out.node ||= process.env.SIERPINSKI_NODE_URL ?? "https://rpc1.testnet.sierpinskichain.com/rpc";
  return out;
}

function demoDeployer() {
  // Prefer an explicit mnemonic file (e.g. the sp1 ops wallet) over the
  // public demo entropy. The file may be a bare mnemonic or a `wallet: ...`
  // line as used by `.sp1_pass`.
  const mnemonicFile = process.env.SPC_DEPLOYER_MNEMONIC_FILE;
  if (mnemonicFile) {
    const text = readFileSync(resolve(ROOT, mnemonicFile), "utf8");
    const line = text.split(/\r?\n/).find((l) => l.startsWith("wallet:")) ?? text;
    const words = line.slice(line.indexOf(":") + 1).trim().split(/\s+/);
    const wallet = HdWallet.fromMnemonic(words, 3);
    if (!wallet) throw new Error(`could not derive a wallet from ${mnemonicFile}`);
    const key = wallet.deriveAccount(0);
    return { wallet, key, address: wallet.address(0), edPub: toPublicKeyBytes(key), demo: false };
  }
  const raw = process.env.SPC_DEPLOYER_ENTROPY ?? "01".repeat(16);
  if (!/^[0-9a-fA-F]{32}$/.test(raw)) throw new Error("SPC_DEPLOYER_ENTROPY must be 32 hex chars (16 bytes)");
  const entropy = Uint8Array.from(raw.match(/../g)!.map((b) => parseInt(b, 16)));
  const wallet = HdWallet.fromEntropy(entropy, 3);
  const key = wallet.deriveAccount(0);
  return { wallet, key, address: wallet.address(0), edPub: toPublicKeyBytes(key), demo: !process.env.SPC_DEPLOYER_ENTROPY };
}

/** v3 address → u64 principal (matches `address.toU64`). */
function principalOf(address: string): bigint {
  const body = address.endsWith(".sp") ? address.slice(0, -3) : address;
  const h = blake3(new TextEncoder().encode("sierpinski-address-u64-v3" + body)).slice(0, 8);
  return new DataView(h.buffer, h.byteOffset, 8).getBigUint64(0, true);
}

let rpcId = 0;
let lastNonce = 0;

function nonce(): number {
  const n = Date.now() * 1000;
  lastNonce = n > lastNonce ? n : lastNonce + 1;
  return lastNonce;
}

/** Generic signed-caller auth for `deployContract` / `callContract`. */
function callerAuth(key: HdKey, method: string, principal: bigint) {
  const ts = Date.now();
  const n = nonce();
  const msg = callerAuthPreimageV3(
    BigInt(chainId),
    method,
    principal,
    ts,
    BigInt(n),
    PQ_ALG.hybridEd25519Mldsa65,
  );
  const pq = derivePqKey(key);
  return {
    caller_pubkey: hex(new Uint8Array([...toPublicKeyBytes(key), ...pq.publicKey])),
    caller_signature: hex(new Uint8Array([...sign(key, msg), ...pqSign("mldsa65", msg, pq.secretKey)])),
    caller_alg: PQ_ALG.hybridEd25519Mldsa65,
    caller_sig_version: 3,
    caller_ts_ms: ts,
    caller_nonce: n,
  };
}

let chainId = 1;
let rpcUrl = "";
let bearer = "";

async function rpc<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id: ++rpcId }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${text.slice(0, 200)}`);
  const json = JSON.parse(text) as { result?: T; error?: { message?: string } };
  if (json.error) throw new Error(`${method}: ${json.error.message ?? text.slice(0, 200)}`);
  return (json.result ?? (json as unknown as T)) as T;
}

function renderManifest(app: App, deployer: string, entries: { name: string; address: string }[]): string {
  const stamp = new Date().toISOString();
  if (app === "mymesra") {
    return `// Auto-generated by sdk/ts/scripts/deploy-contracts-v3.ts — ${stamp}
// v3 contract addresses: Blake3(domain ‖ alg 1 ‖ len(pk) ‖ pk ‖ len(name) ‖ name).
// Deployer v3 address: ${deployer}. Re-run the tool instead of editing this file.

export const CONTRACTS = ${JSON.stringify(entries, null, 2)} as const;

export function getContractAddress(name: string): string {
  return CONTRACTS.find((c) => c.name === name)?.address ?? \`\${name}.sp\`;
}
`;
  }
  const map: Record<string, string> = {};
  for (const e of entries) map[e.name] = e.address;
  return `// Auto-generated by sdk/ts/scripts/deploy-contracts-v3.ts — ${stamp}
// v3 contract addresses for the banking dApp.
// Deployer v3 address: ${deployer}. Re-run the tool instead of editing this file.

export const BANK_CONTRACT_ADDRESSES = ${JSON.stringify(map, null, 2)} as const;
`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const app = APPS[args.app];
  const specs = args.only ? app.specs.filter((s) => s.name === args.only) : app.specs;
  if (specs.length === 0) throw new Error(`--only ${args.only}: no such contract`);
  const d = demoDeployer();
  const principal = principalOf(d.address);

  console.log(`app        ${args.app}`);
  console.log(`deployer   ${d.address}`);
  console.log(`ed25519    ${hex(d.edPub)}`);
  console.log(`principal  ${principal}`);

  const entries = specs.map((s) => ({
    name: s.name,
    address: contractAddressV3(1, d.edPub, s.name),
  }));
  for (const e of entries) console.log(`${e.name.padEnd(20)} ${e.address}`);

  if (args.write && args.only) throw new Error("--write cannot be combined with --only (it would truncate the manifest)");
  if (args.publish) {
    if (d.demo) {
      throw new Error(
        "refusing to publish with the public demo deployer; set SPC_DEPLOYER_MNEMONIC_FILE or SPC_DEPLOYER_ENTROPY",
      );
    }
    assertArtifactsFresh(args.app, specs);
    rpcUrl = args.node;
    bearer = args.token;
    if (!bearer) throw new Error("publishing requires SIERPINSKI_AUTH_TOKEN or --token");
    const info = await rpc<{ chain_id?: number }>("getNodeInfo", {});
    chainId = Number(info.chain_id ?? 0);
    if (!chainId) throw new Error("getNodeInfo did not return a chain_id");
    console.log(`chain_id   ${chainId}`);

    for (const spec of specs) {
      const expected = contractAddressV3(1, d.edPub, spec.name);
      const wasm = readFileSync(resolve(app.artifacts, `${spec.name}.wasm`)).toString("base64");
      const params: Record<string, unknown> = {
        name: spec.name,
        wasm,
        // No explicit `pubkey` for a v3 deployer: the node binds it to the
        // caller address as an alg-1 v3 key, which a hybrid (alg-4) caller
        // address never matches ("pubkey does not match caller"). The node
        // takes the Ed25519 key from the signed `caller_pubkey` instead.
        ...(d.address.length === 47 ? {} : { pubkey: hex(d.edPub) }),
        caller: d.address,
        caller_principal: d.address,
        ...callerAuth(d.key, "deployContract", principal),
      };
      if (spec.token) {
        params.symbol = spec.token.symbol;
        params.decimals = spec.token.decimals;
        params.max_supply = spec.token.maxSupply;
        params.kind = spec.token.kind;
      }
      const deployed = await rpc<{ accepted: boolean; contract_address?: string; error?: string }>("deployContract", params);
      if (!deployed.accepted) throw new Error(`deploy ${spec.name}: ${deployed.error ?? "rejected"}`);
      if (deployed.contract_address !== expected) {
        throw new Error(`deploy ${spec.name}: node returned ${deployed.contract_address}, expected ${expected}`);
      }
      console.log(`deployed   ${spec.name} → ${expected}`);

      if (spec.init) {
        const value = spec.init.value || String(principal);
        const call = await rpc<{ accepted?: boolean; error?: string }>("callContract", {
          contract_address: expected,
          key: spec.init.key,
          value,
          caller: d.address,
          caller_principal: d.address,
          ...callerAuth(d.key, "callContract", principal),
        });
        if (call.accepted === false) throw new Error(`init ${spec.name}: ${call.error ?? "rejected"}`);
        console.log(`init       ${spec.name}.${spec.init.key}`);
      }

      if (spec.token) {
        // The deploy path registers token metadata; no separate read is needed
        // (queryContract is a protected method and rejects unsigned reads).
        console.log(`token      ${spec.token.symbol} registered`);
      }
    }
  }

  if (args.write) {
    writeFileSync(app.manifest, renderManifest(args.app, d.address, entries));
    console.log(`manifest   ${app.manifest}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
