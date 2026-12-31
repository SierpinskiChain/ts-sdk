# @sierpinskichain/sdk

TypeScript SDK for Sierpinski RPC and WebSocket APIs.

## Install

```bash
npm install @sierpinskichain/sdk
```

## Quick Start

```ts
import { SierpinskiClient } from "@sierpinskichain/sdk";

const client = new SierpinskiClient({
  nodeUrl: "https://rpc.testnet.sierpinskichain.com",
  authToken: process.env.SIERPINSKI_RPC_TOKEN,
});

const info = await client.getNodeInfo();
console.log(info.blockHeight);
```

## React Hooks

```ts
import { useBalance } from "@sierpinskichain/sdk/hooks";
```

`react` is an optional peer dependency only needed when importing `@sierpinskichain/sdk/hooks`.

## Umbrella Subpath Imports

Install only the SDK package and import feature surfaces via subpaths:

```ts
import { HdWallet } from "@sierpinskichain/sdk/wallet";
import { ContractClient } from "@sierpinskichain/sdk/contract";
import { StorageClient } from "@sierpinskichain/sdk/storage";
import { AiClient } from "@sierpinskichain/sdk/ai";
import { WalletPanel } from "@sierpinskichain/sdk/wallet-ui";
import { MpcClient, createMpcSigner } from "@sierpinskichain/sdk/mpc";
import { AppStateClient } from "@sierpinskichain/sdk/app-state";
import { SiteClient, manifestFromDir, uploadSite } from "@sierpinskichain/sdk/site";
```

## Hosting a static site (Fractal)

```ts
import { SierpinskiClient } from "@sierpinskichain/sdk";
import { SiteClient, manifestFromDir, uploadSite } from "@sierpinskichain/sdk/site";

const sdk = new SierpinskiClient({ nodeUrl: "https://rpc.testnet.sierpinskichain.com" });
const sites = new SiteClient(sdk, { address: "<owner .sp address>" });

// build the manifest + upload the blobs to the gateway
const site = await manifestFromDir("dist", { routes: { cleanUrls: true } });
await uploadSite(site, "https://gateway.example", { writeToken: "…" });

// publish on chain (fee paid in SPC by the owner's balance)
await sites.publish({ name: "myapp", manifestHash: site.manifestHash });
```

See `docs/site-hosting.md` for the CLI (`fractal deploy`) and routing rules.

## WASM contracts (on-chain modules)

Contracts are deployed as **bytecode**, not source. The node stores the `.wasm`
and executes the exports in its sandbox; your source stays with you.

Contract addresses are **v3** `.sp` addresses (44 Base58 chars + `.sp` = 47),
the same format as wallets. The node derives them from the deployer public key
and the contract name as a CREATE2-style salt. You can reproduce the address
off-chain before deploying:

```ts
import { contractAddressV3, PQ_ALG } from "@sierpinskichain/sdk";

// alg 1 = Ed25519, salt = contract name (matches `pubkeyToContractAddress`).
const expected = contractAddressV3(PQ_ALG.ed25519, pubkeyBytes, "counter");
```

| What you build | Language | Runs where | Source shared? |
|----------------|----------|------------|----------------|
| dApp, bot, indexer, back-office module | TypeScript / any | Off-chain, calls the SDK | Your choice |
| On-chain contract | Zig, Rust, C, AssemblyScript | Node WASM sandbox | Bytecode only |
| Native node module | Zig / C ABI | Validator process | Governed, first-party only |

```ts
import { ContractClient, contractCodeHash } from "@sierpinskichain/sdk/contract";

const contracts = new ContractClient({ nodeUrl });
const wasm = new Uint8Array(await Bun.file("counter.wasm").arrayBuffer());

const deployed = await contracts.deployWasm({
  contract: "counter",
  wasm,
  caller: "your.wallet.sp",
  pubkey: process.env.SPC_PUBKEY, // optional; salts the address with `name`
  verify: true, // waits for getContract().bytecode_hash to match
});

await contracts.callMethod({
  contract: deployed.contract_address,
  method: "increment",
  args: "",
  caller: "your.wallet.sp",
  // auth: signContractCall(key, contract, "increment", "", nonce, chainId),
});

const count = await contracts.queryKey({
  contract: deployed.contract_address,
  key: "count",
});

console.log(deployed.code_hash, count.value);
```

- `deployWasm` accepts `Uint8Array`, `ArrayBuffer`, base64, or `0x`-hex.
- `deployWasm` returns the node-derived `contract_address`; it is a 47-char v3
  address. `contractAddressV3(alg, pk, salt)` computes the same value locally.
- `callMethod` never accepts `wasm_code`; calls always use the deployed bytecode.
- `queryKey` reads KV without executing code.
- `contractCodeHash` returns the same BLAKE3 hash as `getContract().bytecode_hash`.
- `parseContractAbi` and `generateTypeScriptBindings` turn an ABI JSON file into
  typed `callMethod`/`queryKey` wrappers.

Sample modules live in `examples/contracts/counter/`: a Zig contract and an
AssemblyScript (TypeScript-like) contract, both using the same host ABI.

```bash
# Zig and AssemblyScript samples
cd examples/contracts/counter
npm install
npm run build
cd ../../..

SIERPINSKI_RPC_URL=http://127.0.0.1:40406 \
SPC_CALLER=your.wallet.sp \
bun run examples/contract-wasm.ts
```

The ABI JSON can also generate typed wrappers:

```ts
import { generateTypeScriptBindings, parseContractAbi } from "@sierpinskichain/sdk/contract";

const abi = parseContractAbi(abiJson);
const source = generateTypeScriptBindings(abi, { contract: "counter" });
// async increment(params) -> client.callMethod(...)
// async query_count()     -> client.queryKey({ key: "count" })
```

For a production node with `require_signed_callers`, attach the auth envelope to
both deploy and call:

```ts
import { signContractCall } from "@sierpinskichain/sdk";

const auth = signContractCall(key, contractAddress, "increment", "", nonce, chainId);
await contracts.callMethod({ contract: contractAddress, method: "increment", caller, auth });
```

**TypeScript developers:** full TypeScript runs off-chain against the SDK.
On-chain TypeScript must be compiled to WASM with AssemblyScript, or another
language that targets `wasm32` and the host ABI.

## MPC (threshold signing)

MPC accounts sign the same `SignedTx` / `SignedContractCall` shapes as
single-key accounts, so node submission is unchanged:

```ts
import { MpcClient, createMpcSigner, transferEnvelope } from "@sierpinskichain/sdk/mpc";

const client = new MpcClient({
  coordinatorUrl: "https://mpc.bank.example",
  authToken: deviceToken,
});
client.openSession({ autoApprove: true });

const signer = createMpcSigner({
  account: "HGu5FQ9mxrbSjGHEaAHJWMV3FiuvjsNwZAixDuNkRJNS.sp",
  groupPubkeyHex: "00…1f", // 32-byte FROST group key
  policyId: "group:42",
  client,
});

const tx = await signer.signTransaction("HGu5FQ9mxrbSjGHEaAHJWMV3FiuvjsNwZAixDuNkRJNS.sp", recipient, 1_000n, nonce);
await spc.sendTransaction(tx);
```

The SDK does **not** implement FROST. Round participation is delegated to an
audited `FrostDeviceBackend`; without one it fails closed with
`BACKEND_UNAVAILABLE`. The mnemonic is a backup-encryption key (`mpc-backup`),
not a share, and can be rotated without changing the address.

## TriWallet (dApp wallet connection)

TriWallet supports two transports, exported from `@sierpinskichain/sdk/triwallet`:

1. **Popup** — `connectTriWallet`, `signMessageWithTriWallet`, etc. open TriWallet as a popup and communicate via `postMessage`.
2. **Redirect** — for installed PWAs and Safari "Add to Dock" apps, where the popup loses its `window.opener` and cannot respond.

### Redirect flow (Safari PWAs)

Detect when to use it, navigate to TriWallet, then read the result when it navigates back:

```ts
import {
  shouldUseRedirectFlow,
  redirectConnect,
  redirectSignMessage,
  consumeWalletRedirect,
  parseSignResult,
} from "@sierpinskichain/sdk/triwallet";

if (shouldUseRedirectFlow()) {
  // Instead of a popup, navigate the whole page to TriWallet:
  redirectSignMessage(nonce);
}

// On the page TriWallet returns to (same URL + ?spc_response=...):
const res = consumeWalletRedirect(); // null when nothing to consume
if (res?.error) {
  console.error(res.error);
} else if (res?.method === "spc_signMessage") {
  const { signature, pubkey } = parseSignResult(res.result);
  console.log({ signature, pubkey, message: res.message });
}
```

Available helpers:

- `isStandalonePwa()` — is the app running as an installed PWA?
- `shouldUseRedirectFlow()` — standalone PWA on Safari (popup won't work).
- `redirectConnect()` — request accounts via redirect.
- `redirectSignMessage(message)` — sign a message via redirect.
- `redirectSendTransaction(params)` — send a transaction via redirect.
- `redirectRequest(method, params, walletUrl?, returnUri?)` — generic redirect for any `DappMethod`.
- `consumeWalletRedirect()` — read and clear the `spc_response` result from the URL.
- `parseSignResult(raw)` — normalize TriWallet's sign response (it returns a JSON-encoded string; this handles both string and object shapes). For a v3 account it also returns `pq`, the ML-DSA half of the same signature: concatenate `pubkey ‖ pq.pqPubkey` and `signature ‖ pq.pqSignature` to build the hybrid caller-auth envelope.

### Native dApp requests (deep link / App Link)

A native app (Flutter / React Native) has no origin and no `postMessage`.
Declare `origin: "native:<app>"` + a `native_app` marker and TriWallet answers
over a deep link (`bisco://wallet-return?spc_response=…`):

```ts
import {
  buildNativeRequestUrl, createGrantState, parseNativeCallbackUrl,
} from "@sierpinskichain/sdk/triwallet";

// Large payloads (a delegated grant is ~15 KB): create the state at YOUR
// rendezvous first, then pass its id as `spcState`.
const rendezvous = "https://bisco.cc/api/state";
const spcState = await createGrantState(rendezvous);
const url = buildNativeRequestUrl(
  "https://triwallet.org", "spc_signMessage", [message],
  "bisco://wallet-return",
  { scheme: "bisco", name: "BISCO", rendezvous, spcState },
);
// Open `url` in the browser/WebView; TriWallet deep-links back to
// bisco://wallet-return?spc_response=<encoded JSON>.
const response = parseNativeCallbackUrl(deepLink); // { id, result?, error? }
```

- `isNativeOrigin`, `schemeOf`, `isCustomSchemeUri` — the rules TriWallet applies (a custom-scheme `redirect_uri` only with a matching `native_app` marker).
- `nativeRequestFields(opts)` / `buildNativeRequestUrl(...)` — build the request; throws on a malformed scheme, a non-custom `redirect_uri`, or a scheme mismatch.
- `parseNativeResponse(spcResponse)` / `parseNativeCallbackUrl(url)` — read the `spc_response` from the deep link.
- `createGrantState(rendezvous)` / `fetchGrantState(rendezvous, state)` — the dApp-hosted grant rendezvous (`POST <rendezvous>` → `{state}`; TriWallet posts the grant to `<rendezvous>/<state>` and returns that id as `spc_grant_state`).

## App Namespace (`app-state`)

`AppStateClient` is the tenant data plane: an owner creates a namespace, grants
roles, writes key/value ops through consensus, and reads with a short-lived
wallet session. Writes carry a caller signature; `prepare()` returns the exact
preimage per emitted op, and `proofs` binds the gossip payload to that signature.

```ts
import { AppStateClient, createSessionStatement } from "@sierpinskichain/sdk/app-state";

const app = new AppStateClient({ nodeUrl, authToken });
const { namespaceId } = await app.createApp({ appId: "notes", address });

// Reads: sign one session statement, reuse it until expiry.
const statement = createSessionStatement(chainId, address, expiryMs, nonce);
const session = { pubkeyHex, signatureHex: await wallet.sign(statement), expiryMs, nonce };
const page = await app.list({ namespaceId, address, prefix: "note:", session });

// Writes: sign the exact preimage the node will commit.
const prepared = await app.prepare({
  op: "appPut", namespaceId, key: "note:1", address, value: "hello", nonce: 1,
});
const proofs = await Promise.all(
  prepared.ops.map(async (op) => ({
    pubkey: pubkeyHex,
    signature: await wallet.sign(op.preimage),
    nonce: op.nonce,
  })),
);
await app.put({ namespaceId, key: "note:1", address, value: "hello", proofs });
```

Lifecycle (owner only):

```ts
await app.freeze({ namespaceId, address });   // reads stay, writes rejected
await app.unfreeze({ namespaceId, address });
await app.retire({ namespaceId, address });   // permanent
```

Methods: `createApp`, `get`, `list`, `put`, `grant`, `revoke`, `root`,
`prepare`, `freeze`, `unfreeze`, `retire`, `height`, `waitForHeight`,
`subscribeBlocks`, `sealGrant`, `openGrant`. Sessions are accepted on reads
only; writes use the caller signature and may carry one proof per op.

## Release Channels

- `next`: release candidates (`x.y.z-rc.n`)
- `latest`: stable public release

See `docs/sdk-public-release.md` for release process.

## Published Examples

The npm package includes runnable examples under:

- `examples/`
- `examples/wallet-ui.tsx` for `WalletPanel` integration
