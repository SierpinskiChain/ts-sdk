/**
 * Deploy and exercise the sample counter contract.
 *
 *   SIERPINSKI_RPC_URL=http://127.0.0.1:40406 \
 *   SPC_CALLER=your.wallet.sp \
 *   SPC_PUBKEY=<64-hex ed25519 public key, optional> \
 *   bun run examples/contract-wasm.ts
 *
 * Set `SPC_PUBKEY` to derive the contract address from `pubkey + name`. Without
 * it the node falls back to the caller address as the contract address. On a
 * node with `require_signed_callers`, pass `auth` from `signContractCall()` to
 * both `deployWasm` and `callMethod`.
 */
import { readFileSync } from "node:fs";
import { ContractClient, parseContractAbi } from "@sierpinskichain/sdk/contract";

const NODE_URL = process.env.SIERPINSKI_RPC_URL ?? "http://127.0.0.1:40406";
const CALLER = process.env.SPC_CALLER ?? "";
const PUBKEY = process.env.SPC_PUBKEY;

async function main(): Promise<void> {
  if (!CALLER) throw new Error("set SPC_CALLER to a funded .sp address");

  const contracts = new ContractClient({ nodeUrl: NODE_URL });
  const wasm = readFileSync(
    new URL("./contracts/counter/zig-counter.wasm", import.meta.url),
  );
  const abi = parseContractAbi(
    readFileSync(new URL("./contracts/counter/counter.abi.json", import.meta.url), "utf8"),
  );

  const deployed = await contracts.deployWasm({
    contract: abi.name ?? "counter",
    wasm,
    caller: CALLER,
    pubkey: PUBKEY,
    verify: true,
  });
  console.log("deployed:", deployed.contract_address);
  console.log("code hash:", deployed.code_hash);

  const call = await contracts.callMethod({
    contract: deployed.contract_address,
    method: "increment",
    args: "",
    caller: CALLER,
  });
  console.log("increment:", call.result ?? call.tx_hash);

  const count = await contracts.queryKey({
    contract: deployed.contract_address,
    key: "count",
  });
  console.log("count:", count.value ?? "(missing)");

  contracts.disconnect();
}

void main();
