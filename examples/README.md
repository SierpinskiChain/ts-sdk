# SDK Examples

This folder is published with `@sierpinskichain/sdk` and provides runnable references for common flows.

Included examples:
- `wallet-generate.ts`
- `send-transaction.ts`
- `contract-deploy-call.ts` (legacy KV-only contract calls)
- `contract-wasm.ts` (deploy, verify, call and query a WASM contract)
- `contracts/counter/` (AssemblyScript and Zig sample modules)
- `storage-upload.ts`
- `ai-infer.ts`
- `subscribe-events.ts`
- `wallet-ui.tsx`

Environment variables used by examples:
- `SIERPINSKI_RPC_URL` (default: `http://127.0.0.1:40406`)
- `SIERPINSKI_WS_URL` (default: `ws://127.0.0.1:40407/ws`)
- `SPC_CALLER` (contract sample caller `.sp` address)
- `SPC_PUBKEY` (optional deployer public key for a name-salted contract address)
