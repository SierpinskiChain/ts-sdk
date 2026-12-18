# Counter contract (sample module)

A minimal Sierpinski contract in two languages:

| File | Language | Build output |
|------|----------|--------------|
| `counter.zig` | Zig | `zig-counter.wasm` |
| `counter.ts` | AssemblyScript | `as-counter.wasm` |
| `counter.abi.json` | ABI | consumed by the SDK |

The contract stores one decimal ASCII value under the KV key `count`.

## Host ABI

The node invokes an exported function with no parameters:

| Offset | Contents |
|--------|----------|
| `0` | caller `.sp` address (UTF-8, no NUL guarantee) |
| `32` | pipe-delimited args string |
| `256` | output buffer (NUL-terminated, max 256 bytes) |

Host imports:

```text
env.host_getCaller() -> i32
env.host_read(key_ptr, key_len, out_ptr) -> i32
env.host_write(key_ptr, key_len, value_ptr, value_len) -> i32
```

The return value is an `i32` status: `0` is success, any other value is an
application error code. The node also reads the NUL-terminated output buffer at
offset 256 and returns it as `result`.

## Build

```bash
npm install          # installs the AssemblyScript compiler
npm run build:zig    # Zig -> zig-counter.wasm
npm run build:as     # AssemblyScript -> as-counter.wasm
# or both
npm run build
```

Equivalent raw commands:

```bash
# Zig only
zig build-exe -target wasm32-freestanding -O ReleaseSmall -fno-entry \
  -rdynamic --export=increment --export=reset --export=query_count \
  counter.zig -femit-bin=zig-counter.wasm

# AssemblyScript only
npx asc counter.ts -o as-counter.wasm --optimize --runtime stub --use abort= \
  --initialMemory 2 --maximumMemory 256
```

`--initialMemory` is required. Without it AssemblyScript emits a zero-page
memory and the contract cannot access the host-ABI offsets (it will hang or trap
before the first host call).

Both outputs import only `env.host_read` and `env.host_write`, so they load under
the node's current host ABI.

## Deploy and call

From `sdk/ts`:

```bash
# build the sample first
./examples/contracts/counter/build.sh

SIERPINSKI_RPC_URL=http://127.0.0.1:40406 \
SPC_CALLER=your.wallet.sp \
bun run examples/contract-wasm.ts
```

The example deploys `counter.wasm`, verifies the stored bytecode hash, calls
`increment`, and reads `count` with `queryContract`.

### Why `query_count` is not called

`queryContract` reads a KV key without executing bytecode, so the SDK ABI marks
`query_count` as a `query` method and maps it to the `count` key. That is cheaper
and cannot mutate state. `increment`/`reset` are `call` methods because they
write.

## Security note

The SDK sends bytecode only to `deployContract`. `callMethod` never accepts
`wasm_code`; a call always executes the code already stored for the contract.
Do not build clients that rely on caller-supplied bytecode at call time.
