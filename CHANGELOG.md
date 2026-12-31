# Changelog

All notable changes to `@sierpinskichain/sdk` are documented in this file.

## 1.25.0 - 2026-12-31

### Added — native dApp requests to TriWallet (deep link / App Link)

A native app (Flutter / React Native) has no origin and no `postMessage`. It
now declares `origin: "native:<app>"` + a `native_app` marker, and TriWallet
answers over a deep link (`bisco://wallet-return?spc_response=…`). New in
`@sierpinskichain/sdk/triwallet`:

- `isNativeOrigin`, `schemeOf`, `isCustomSchemeUri` — the same rules
  TriWallet applies (a custom-scheme `redirect_uri` is accepted only with a
  matching `native_app` marker).
- `nativeRequestFields(opts)` / `buildNativeRequestUrl(walletUrl, method,
  params, redirectUri, opts)` — build the `origin: "native:<app>"` request
  with `native_app: { scheme, name?, rendezvous? }` and optional `spc_state`.
  Throws on a malformed scheme, a non-custom `redirect_uri`, or a scheme
  mismatch.
- `parseNativeResponse(spcResponse)` / `parseNativeCallbackUrl(url)` — read the
  `spc_response` a deep link carries back.
- `createGrantState(rendezvous)` / `fetchGrantState(rendezvous, state)` — the
  delegated-grant rendezvous. **The dApp hosts it**: `POST <rendezvous>` →
  `{state}`, pass that id as `spc_state` in the request; TriWallet posts the
  (~15 KB) grant to `<rendezvous>/<state>` and returns the same id as
  `spc_grant_state` in the deep link.
- `DappRequest` gained `native_app?: NativeAppMarker` and `spc_state?: string`.

## 1.23.0 - 2026-12-30

### Added — `PeerInfo.healthy` and `PeerInfo.active`

- `PeerInfo` (from `getPeers()`) gained `healthy?: boolean` and
  `active?: boolean`. `connected` is only this node's own P2P socket — a root
  node dials its triangle and holds no socket to the leaf set — so `healthy` is
  the node's "is this node alive" answer (connected, or an active roster member
  participating in the committed consensus), and `active` marks a member of the
  active roster (seat holder/owner, or a staked leaf set). Both are optional:
  nodes that predate the fields omit them, so consumers should fall back to
  `connected`.

## 1.22.0 - 2026-12-27

### Fixed — RPC URL normalization

- `normalizeNodeUrl(url)` (exported): strips a trailing `/` and a trailing
  `/rpc`, so passing an old-style endpoint (`https://host/rpc`) no longer
  produces `…/rpc/rpc` (404). The client appends `/rpc` itself.
- `SierpinskiClient` and `ContractClient` now normalise `nodeUrl` (and
  `fallbackNodeUrls`) for both the HTTP RPC path and the derived `/ws` URL.
- Docs: examples now point at the single public front
  `https://rpc.testnet.sierpinskichain.com` (base URL, no `/rpc`); the retired
  `rpc1.testnet` and `wallet.testnet` hosts are gone.

## 1.21.0 - 2026-12-24

### Added — per-site replica override on upload

- `UploadOptions.replicas` (on `uploadSite` / `uploadBlobs`): append
  `?replicas=N` to each `PUT /blob/:hash`, asking the storage network for a
  wider holder set than the K=3 default. `--replicas 13` pins a site to every
  provider so any node can serve it locally. Omit for the default (no query
  string is sent).

## 1.20.0 - 2026-12-24

### Added — `getPeers()` (live peer table)

- `SierpinskiClient.getPeers(): Promise<PeerInfo[]>` — the node's live peer
  table: `{ id, host, port, status, connected, tip }`. A peer appears when it is
  configured/connected and flips to `status: "disconnected"` when it goes away,
  so services can build their node list from it instead of hardcoding endpoints.
- `PeerInfo` exported from the package root.

## 1.19.0 - 2026-12-22

### Added — per-network site host suffix

- `SITE_HOST_SUFFIX_MAINNET` (`spcapp.net`), `SITE_HOST_SUFFIX_TESTNET`
  (`spcapp.dev`) and `siteHostSuffixForChain(chainId)` — mirrors
  `SiteEngine.hostSuffixForChain` on the node: the test network (chain id 2)
  uses `spcapp.dev`, mainnet/others `spcapp.net`.

## 1.18.0 - 2026-12-22

### Added — storage delegate helpers

- `STORAGE_DELEGATE_SCOPE` (`"storage"`), `storageDelegateCallMessage`,
  `storageDelegateArgsPut`, `storageDelegateArgsDelete`,
  `storageShardsDigestHex` — mirror the node's `state_op_proof` so a delegate
  key signs `storagePut` / `storageDelete` (delegate session, §5.9).

## 1.17.0 - 2026-12-22

### Added — `StorageV2.pin` / `unpin`

- `StorageV2.pin(id)` → `{ id, pinned }` via `storagePin`; `unpin(id)` via
  `storageUnpin`. A pinned object is never tiered out / GC-eligible; only the
  recorded owner (when the object has one) may change the pin.

## 1.16.0 - 2026-12-22

### Added — Storage v2 (`@sierpinskichain/sdk/storage-v2`)

New subpath export with the Storage v2 client and its pure helpers, matching
`sdk/dart` and the node's `storage*` v2 RPCs (`docs/storage-v2-proposal.md`):

- `StorageV2` — `put`, `get`, `head`, `delete`, `quota`, `providers`. `put`
  content-addresses with BLAKE3, seals `client-key` objects client-side, and
  erasure-codes large objects (`k=8, p=3`, degraded to the active provider
  count on small clusters). `get` verifies `blake3(bytes) === id` before
  returning or decrypting.
- `StorageV2Error` — typed codes (`NotFound`, `Unavailable`, `QuotaExceeded`,
  `IntegrityFailed`, `AuthRequired`, `RpcError`, `BadRequest`) mapped from wire
  errors.
- `placementFor`, `shardId`, `objectId`, `defaultK` — the weighted rendezvous
  (HRW) placement function and shard/content ids, verified against the shared
  `zig/src/core/storage_v2_vectors.json` test vectors.
- `gfMul`, `gfInv`, `xpow`, `encodeShards`, `decodeShards`, `encodeObject`,
  `decodeObject` — Reed–Solomon over GF(256) (poly `0x11d`).
- `deriveObjectKey`, `encryptObject`, `decryptObject` — HKDF-SHA256 + AES-256-GCM
  client-key sealing (`version ‖ salt ‖ iv ‖ sealed ‖ tag`).

## 1.15.0 - 2026-12-20

### Added
- `client.rpcBatch(requests)` — send many reads in one round-trip via the node's
  `rpcBatch` method. Returns one `{ result }` / `{ error }` per request
  (`requests: [{ method, params }]`); works through the Fractal `/api/rpc` edge.
- Types `RpcBatchRequest` and `RpcBatchResult<T>` (discriminated union:
  `{ result }` or `{ error }`) exported from the package root.

### Hardened
- `rpcBatch` splits requests past the per-call cap (100) across several
  `rpcBatch` POSTs and keeps results aligned 1:1 with the input.
- Results are aligned by `id`: a missing slot returns a per-item error instead
  of shifting later results onto the wrong request.
- The handler's batch-level `{"accepted":false,"error":"…"}` answer is surfaced
  as a per-item `{ error }` for every request.

## 1.14.0 - 2026-12-19

### Added — delegated contract-write sessions

Sign once, then write: the owner signs a `callerDelegateGrant` op; the app then
signs each `callContract` with the delegate key (no popup per message), scoped
to one contract method and bounded by expiry / use cap.

- `contractDelegateCallMessage(chainId, owner, contract, method, args, ts, nonce)`
  — the `spc-contract-call-delegate-v1|…` preimage the delegate key signs.
- `encodeDelegateGrantOp(input)` — the `caller_delegate_grant` op bytes.
- `encodeDelegateRevokeOp(owner, grantId, pkHash?)` — the revoke op bytes.
- `deriveGrantId(owner, delegatePubkey, contract, method)` — matches the node's
  `delegates.deriveGrantId`.
- `delegatePubkeyHash(pk)` — BLAKE3-256 of the delegate public key.
- Types `DelegateGrantInput`; re-exported from the package root.

## 1.13.0 - 2026-12-19

### Changed
- **New wallets are BIP39 24 words (256-bit)** — `HdWallet.generate()` and
  `HdWallet.generateBip39()` now default to 32 bytes of entropy (24 words,
  the Sierpinski standard). 12 words (128-bit) stays as an explicit opt-in
  (`generateBip39(…, 16)`); every valid BIP39 length still imports.
- `validateMnemonicPhrase` (wallet-ui) accepts BIP39 12–24-word and legacy
  16/17-word phrases.

## 1.12.0 - 2026-12-19

### Added
- **Fractal custom-domain verification & wallet-signed writes**:
  - `SiteClient.verifyDomain({ domain, address? })` — checks the
    `_fractal.<domain>` TXT challenge (`fractal-verify=<challenge hex>`) and
    queues activation (`siteDomainVerify`).
  - `SiteClient.dnsResolve(name)` — `{ name, txt[] }` from the node resolver.
  - `SiteClient.prepare(params)` — build the op hash + state-op preimage a
    wallet signs for a site write (`sitePrepare`, mirrors `appPrepare`); the
    write accepts the returned `now` so the rebuilt op bytes match the proof.
  - `domainTxtRecord(domain, challengeHex)` helper → `{ name, type: "TXT", value }`.
  - Types `DomainTxtRecord`, `SitePrepareParams`, `PreparedSiteOp`.

## 1.11.0 - 2026-12-19

### Added
- **Fractal site hosting client** (`@sierpinskichain/sdk/site`, also exported from
  the root):
  - `SiteClient` — `publish` / `renew` / `addDomain` / `removeDomain` / `retire` /
    `get` (by name, id or derived address) / `list` / `resolveHost`.
  - `buildManifest` + `manifestFromDir(dir)` — walk a static site into the
    content-addressed manifest (`{v, entry, fallback, routes, files}`).
  - `uploadSite` / `uploadBlobs` — idempotent `PUT /blob/:hash` upload to the blob
    gateway (skips blobs already present).
  - `normalizeRoutes` / `routesFromFile` and the `Routes` type — declarative
    `redirects` / `rewrites` / `headers` / `cleanUrls` / `notFound` folded into
    the manifest (and thus signed via `manifest_hash`).
  - Derived v3 `.sp` site address: `siteAddressFromPrincipal(ownerU64, name)`,
    `siteAddress(ownerAddress, name)`, `addressToPrincipal(address)`,
    `isV3SpAddress` — mirrors `SiteEngine.deriveSiteAddress` in the node
    (`Base58(blake3("sierpinski-site-v3" ‖ owner_le64 ‖ name)[0..32])`, padded
    to 44 chars + `.sp`; KAT: owner 7 / `myapp` →
    `8H3uhhVFTgqe3Bkzhk3ivYhCY7PL6eBgUXuZz4cdbh6e.sp`).
- **`signCallerAuthPq(key, method, principal, nonce, { chainId })`** — hybrid
  (Ed25519 ‖ ML-DSA-65) or PQ-only caller-auth envelope over
  `callerAuthPreimageV3`, for v3-address write RPCs.
- `contentTypeFor`, `hashBytes`, `sitePathFor`, `siteHost`, `isValidSiteName`,
  `DEFAULT_ENTRY`, `PERIOD_SECS`, `MAX_PERIODS` helpers.

### Notes
- `site_id` remains the compact `u64` key on chain; the 47-char v3 `.sp` address
  is derived from `(owner, name)` and stored on the `SiteRecord`.

## 1.10.2 - 2026-12-18

### Changed
- **Public repository moved** to `SierpinskiChain/ts-sdk` (was
  `SierpinskiChain/sierpinskichain-sdk`). `package.json` `repository.url` and
  the npm provenance metadata now point at the new repo.

## 1.10.1 - 2026-12-15

### Fixed
- **`buildUnshieldWitness` with a real account recipient.** `exitRecipient`
  is a u64 principal (`addrToU64(to)`), which exceeds `2^53`: typed as
  `number`, `JSON.stringify` rounded it and the prover committed a different
  `exit_recipient` than the node verifies (so every unshield to a real
  account failed proof verification). It now accepts `number | bigint`, and
  `ConfidentialWallet.prove` serialises bigint fields as exact JSON integer
  literals.

## 1.9.0 - 2026-12-10

### Changed (breaking)
- **Chain-bound contract-call signature.** The `callContract` preimage now
  includes the chain id:
  `spc-contract-call-v1|{chain_id}|{contract}|{method}|{args}|{ts}|{nonce}`.
  This stops a signature produced on one chain from authorising the same call on
  another. Every producer must pass the chain id:
  `contractCallSigningMessage(...)`,
  `signContractCall(key, contract, method, args, nonce, chainId)`,
  `signContractCallWithWallet(...)`, `signContractCallWithMpc(...)`,
  `signContractCallPq(key, contract, method, args, nonce, { chainId, ... })`,
  `MpcSigner.signContractCall(..., chainId)`, and
  `contractCallMessage(..., chainId)`. The MPC `contract_call` envelope preimage
  now includes its `chain_id` payload field. Calls signed with the old form are
  rejected by the node.

## 1.8.0 - 2026-12-09

### Added
- **WASM contract client**: `ContractClient.deployWasm`, `callMethod`,
  `queryKey`, `getContract` and `waitForCode`. `deployWasm` accepts bytes,
  ArrayBuffer, base64 or `0x`-hex, returns the bytecode hash, and verifies it
  against `getContract().bytecode_hash` by default.
- **Bytecode helpers**: `toWasmBytes`, `wasmToBase64`, `contractCodeHash`.
- **ABI helpers**: `parseContractAbi` and updated
  `generateTypeScriptBindings`, which now emits typed `callMethod`/`queryKey`
  wrappers. `query_`/`get_`/`read_`/`view_` exports infer a KV key.
- **Sample modules**: `examples/contracts/counter/` with Zig and AssemblyScript
  implementations plus `counter.abi.json`, and `examples/contract-wasm.ts`.

### Changed
- Contract response types now match the node fields (`contract_address`,
  `bytecode_hash`, `method`, `result`); the legacy `contract` field remains as a
  compatibility alias.
- `generateTypeScriptBindings` now targets the WASM methods instead of the legacy
  key/value helpers.

### Security
- `callMethod` refuses caller-supplied `wasm_code`; calls execute only the
  bytecode already deployed to the contract.

## 1.7.2 - 2026-12-07

### Changed
- Version aligned with the node/CLI 1.7.2 release train. **No SDK API
  changes**: the node now labels accounting/App Namespace transactions in its
  explorer-facing transaction JSON, and the banking dApp keeps its session
  account and linked TriWallet address consistent.

## 1.7.1 - 2026-12-07

### Changed
- Version aligned with the node/CLI 1.7.1 release train (restart-divergence
  consensus fix). **No SDK API changes**: the wire addition is an optional
  COMMIT payload handled entirely by the nodes.

## 1.7.0 - 2026-12-07

### Changed
- Version aligned with the node/CLI 1.7.0 release train for the v3-only
  address migration. **No SDK API changes**: HD wallets and TriWallet still
  default to v3 (47-character) addresses, and the v1/v2 helpers remain for
  historical chains.
- **Note:** v3-only chains reject v1/v2 addresses at the node boundary. Pass
  v3 addresses to `rpc`, `sendTransaction`, and the token/banking helpers.

## 1.6.4 - 2026-12-06

### Added
- **App Namespace client**: `AppStateClient.prepare()` returns the exact
  preimage per emitted op (`spc-state-op-v1|…`), and `createApp`, `put`,
  `grant`, `revoke`, `freeze`, `unfreeze`, `retire` accept `proofs` so gossip
  peers verify the caller and payload.
- `freeze`/`unfreeze`/`retire` (owner-only) and `AppFlagResult`.
- `StateOpProofInput`, `PreparedBatch`, `PreparedOp`, `PrepareParams` types.
- README section and `examples/app-state.ts`.

### Changed
- The flag write helpers do not accept a read session; the node rejects
  sessions on writes.

### Release
- `prepublishOnly` runs test, typecheck, build and `check:exports` (14
  subpaths).
- `dist/` is no longer tracked in git; the build regenerates it from `src/`.

## 1.6.3 - 2026-12-05

### Fixed
- **`@sierpinskichain/sdk/wallet-ui` shipped empty.** `src/wallet-ui.ts` and
  `src/wallet-ui.tsx` compiled to the same `dist/*/wallet-ui.js` path, and the
  `.ts` shim emitted a self-referential re-export, so the subpath resolved to
  `{}` (the `.tsx` implementation was overwritten). This affected the published
  1.6.1 and 1.6.2. The shim is removed, the component imports `./wallet.js`
  relatively (not through the package's own exports map), and the default React
  import is gone (the `react-jsx` transform does not need it).

### Build
- Added `bun run check:exports`, which fails if any subpath in the published
  `exports` map re-exports its own compiled file. `prepublishOnly` now runs it
  after the build, so an empty entry point cannot ship again.

## 1.6.2 - 2026-12-05

### Changed
- Version aligned with the node/CLI 1.6.2 release train
  (`kyc_self_attest`, chain-attested Level 1). No SDK API changes.

## 1.6.1 - 2026-12-04

### Fixed
- **`parseSignResult` dropped the v3 PQ binding.** TriWallet's
  `spc_signMessage` returns `pq: { address, alg, pqPubkey, pqSignature }` for a
  v3 hybrid account (Ed25519 ‖ ML-DSA-65), but the parser discarded it, so a
  dApp could not assemble the hybrid caller-auth envelope a v3 address
  requires (the node rejected the bare Ed25519 half with
  `Caller principal/signature mismatch`). `TriWalletSignResult` now exposes an
  optional `pq` (new `TriWalletPqBinding`), and `parseSignResult` preserves it
  from both the object and JSON-string reply shapes. Additive: v1/v2 results
  are unchanged.

### Build
- Regenerated `dist/`, which also picked up the committed `getNames` /
  `resolveName` client methods from P23-T15 that the checked-in build had
  missed. No new source change beyond `triwallet.ts`.

## 1.6.0 - 2026-12-04

### Changed
- **New wallets default to v3-PQC.** `HdWallet.generate()`, `fromEntropy()`,
  `fromMnemonic()`, `fromBip39Mnemonic()`, `fromBip39Entropy()` and `fromSeed()`
  now derive 44-char (47 with `.sp`) algorithm-tagged addresses with a hybrid
  Ed25519 ‖ ML-DSA-65 key, and `sign()` emits a `sig_version: 3` envelope.
  v1/v2 wallets remain available by passing `1` or `2` to the factories.
  `SignedTx.sig_version` is widened to `1 | 2 | 3 | 4` and gains `alg`.

### Added
- **Post-quantum migration + at-rest helpers** — additive:
  - `pqAccountAddress(key, { mode, alg })` — derive the v3 address for a hybrid
    or PQ-only key.
  - `signContractCallPq()` — PQ envelope for contract-caller auth (hybrid by
    default; PQ-only for v3 callers).
  - `planPqMigration()` / `newPqJournal()` / `resumePqJournal()` /
    `markPqStep()` / `pqJournalProgress()` — resumable v1/v2 → v3 migration
    planner and journal.
  - `wrapSecret()` / `unwrapSecret()` / `rewrapSecret()` / `generateKemKeyPair()`
    — ML-KEM-768 at-rest envelope, byte-compatible with the Zig `kem_wrap` and
    `sierpinski rewrap-envelope`.
- **Post-quantum signing (P23-T5)** — additive; existing Ed25519 wallets are
  unchanged:
  - `derivePqKey()` — HKDF-SHA256 derivation of an ML-DSA key from the Ed25519
    HD key (one mnemonic, deterministic keys, nothing new to back up).
  - `signTransferPq()` / `verifyTransferPq()` — hybrid (`sig_version` 3:
    Ed25519 ‖ ML-DSA, both must verify) and PQ-only (`sig_version` 4).
  - `addressV3()` / `isV3Address()` — 256-bit, algorithm-tagged `.sp`
    addresses (47 chars).
  - v3 preimages: `transferPreimageV3`, `tokenTransferPreimageV3`,
    `callerAuthPreimageV3`, with `SIG_VERSION_V3`/`SIG_VERSION_V4`.
  - `@noble/post-quantum` is now a runtime dependency.
  - Byte compatibility is pinned by cross-language KATs (`pq-kat.test.ts`)
    against the Zig implementation.
- **MPC (threshold signing) surface** — additive; single-key signing is unchanged:
  - `@sierpinskichain/sdk/mpc`: `MpcClient` (coordinator transport + in-memory
    sessions), envelope binding (byte-compatible with `services/mpc`), typed
    `MpcError`/`MpcErrorCode`, encrypted `D1` backup, WebAuthn PRF helpers, and
    `createMpcSigner`.
  - `@sierpinskichain/sdk/wallet-frost`: `MpcSigner`, `Signer`, and the
    `FrostDeviceBackend` seam. No hand-rolled FROST: without an audited backend
    round participation fails closed (`BACKEND_UNAVAILABLE`).
  - `@sierpinskichain/sdk/mpc-react`: `useMpcSession()` hook.
  - `signTransactionWithMpc()` / `signContractCallWithMpc()`.
  - `TriWalletProvider.getAccountKind()` / `openMpcSession()`; `TriWalletState`
    gains `accountKind` and `stepUpPending`.
- Redirect-based TriWallet connection flow for installed PWAs and Safari
  "Add to Dock" apps (where the popup loses `window.opener`):
  - `isStandalonePwa()`, `shouldUseRedirectFlow()`
  - `redirectConnect()`, `redirectSignMessage()`, `redirectSendTransaction()`
  - `redirectRequest()` (generic, any `DappMethod`)
  - `consumeWalletRedirect()`
  - `parseSignResult()` — normalizes TriWallet's JSON-string sign response

## 0.2.6 - 2026-08-23

### Changed
- Update default `TRIWALLET_URL` to `https://triwallet.org` (was `https://triwallet.sierpinskichain.com`).

## 0.2.2 - 2026-07-28

### Added
- Multi-sig (MultiSig) RPC methods on `SierpinskiClient`:
  - `createMultisig(signers, threshold)` — create m-of-n vault
  - `getMultisigAccount(account_id)` — fetch account with signers
  - `getMultisigPendingTxs(account_id)` — list pending proposals
  - `proposeMultisigTx(account_id, type, data)` — propose a transaction
  - `approveMultisigTx(account_id, tx_id)` — approve a pending tx
  - `executeMultisigTx(account_id, tx_id)` — execute when threshold met
  - `cancelMultisigTx(account_id, tx_id)` — cancel a proposal
  - `revokeMultisigApproval(account_id, tx_id)` — remove an approval
- 18 new types exported: `ProposalType`, `ProposalStatus`, `MultisigAccount`,
  `MultisigPendingTx`, `MultisigSigner`, `CreateMultisigParams/Result`,
  `ProposeMultisigTxParams/Result`, `ApproveMultisigTxParams/Result`,
  `ExecuteMultisigTxParams/Result`, `CancelMultisigTxParams`,
  `RevokeMultisigApprovalParams`, `MultisigActionResult`

## 0.1.6 - 2026-05-19

### Added
- Publish `examples/` folder in npm package contents.
- Added package-bundled example set including `wallet-ui.tsx` (`WalletPanel` integration).

## 0.1.3 -2026-05-05

Added generic `rpc()` now auto-adds `caller_principal: 0` for object params when missing.

## 0.1.2-next.0 - 2026-04-29

### Highlights
- Added umbrella SDK package surface so developers can install a single package and import all major client APIs.
- Introduced feature subpath exports:
  - `@sierpinskichain/sdk/wallet`
  - `@sierpinskichain/sdk/contract`
  - `@sierpinskichain/sdk/storage`
  - `@sierpinskichain/sdk/ai`
  - `@sierpinskichain/sdk/wallet-ui`
- Added root-level convenience exports from `@sierpinskichain/sdk`:
  - `HdWallet`
  - `ContractClient`
  - `StorageClient`
  - `AiClient`

### Developer Experience
- `create-sierpinski-app` scaffold now defaults to single-package onboarding (`@sierpinskichain/sdk`) and SDK subpath imports.
- Examples updated to use `@sierpinskichain/sdk` and SDK subpaths.
- Release runbook updated with package surface guidance.
- Added publish helper script:
  - `ops/testnet-v1/scripts/publish_sdk_release.sh`

### Validation
- SDK tests passed.
- SDK typecheck passed.
- SDK build passed.
- Scaffolder tests passed.

### Notes
- This is a `next` channel prerelease for validation before `latest`.
- No breaking changes intended for existing `@sierpinskichain/sdk` core client imports.
