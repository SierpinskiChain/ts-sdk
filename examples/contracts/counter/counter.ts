// Counter — Sierpinski contract in AssemblyScript (TypeScript-like, not TS).
//
// The host writes the caller address at memory offset 0 and args at offset 32.
// Exported methods take no parameters, read those buffers, and return an i32
// status. Output is read from offset 256.
//
// Build (no runtime imports; the node only provides the three host functions):
//   npx asc counter.ts -o as-counter.wasm --optimize --runtime stub --use abort= \
//     --initialMemory 2 --maximumMemory 256
//
// `--initialMemory` is required: AssemblyScript otherwise emits a zero-page
// memory, and the first store to the host-ABI offsets cannot complete.
//
// Deploy the resulting .wasm with ContractClient.deployWasm().

@external("env", "host_getCaller")
declare function host_getCaller(): i32;
@external("env", "host_read")
declare function host_read(keyPtr: i32, keyLen: i32, outPtr: i32): i32;
@external("env", "host_write")
declare function host_write(keyPtr: i32, keyLen: i32, valPtr: i32, valLen: i32): i32;

const OUT: i32 = 256;
const SCRATCH: i32 = 512;
const VALUE: i32 = 768;
const KEY: i32 = 896; // "count"

function writeKey(): void {
  store<u8>(KEY + 0, 0x63); // c
  store<u8>(KEY + 1, 0x6f); // o
  store<u8>(KEY + 2, 0x75); // u
  store<u8>(KEY + 3, 0x6e); // n
  store<u8>(KEY + 4, 0x74); // t
}

function parseCount(): i32 {
  writeKey();
  const len = host_read(KEY, 5, SCRATCH);
  let n: i32 = 0;
  for (let i: i32 = 0; i < len; i++) {
    const c = load<u8>(SCRATCH + i);
    if (c < 48 || c > 57) break;
    n = n * 10 + (c - 48);
  }
  return n;
}

function format(n: i32, at: i32): i32 {
  if (n == 0) {
    store<u8>(at, 48);
    return 1;
  }
  let len: i32 = 0;
  let tmp = n;
  while (tmp > 0) {
    store<u8>(at + len, 48 + (tmp % 10));
    tmp = tmp / 10;
    len++;
  }
  let i: i32 = 0;
  let j: i32 = len - 1;
  while (i < j) {
    const a = load<u8>(at + i);
    const b = load<u8>(at + j);
    store<u8>(at + i, b);
    store<u8>(at + j, a);
    i++;
    j--;
  }
  return len;
}

function output(n: i32): void {
  const len = format(n, OUT);
  store<u8>(OUT + len, 0);
}

export function increment(): i32 {
  writeKey();
  const next = parseCount() + 1;
  const len = format(next, VALUE);
  output(next);
  host_write(KEY, 5, VALUE, len);
  return 0;
}

export function reset(): i32 {
  writeKey();
  const len = format(0, VALUE);
  output(0);
  host_write(KEY, 5, VALUE, len);
  return 0;
}

export function query_count(): i32 {
  output(parseCount());
  return 0;
}
