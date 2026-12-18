/**
 * Post-quantum wallet signing (P23-T5).
 *
 * Address and preimage vectors match `zig/src/core/domain.zig` and
 * `zig/src/core/address.zig` (see also `docs/address-v3-spec.md`).
 */
import { test, expect } from "bun:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { transferPreimageV3 } from "./domain.js";
import { addressV3, contractAddressV3, derivePqKey, PQ_ALG, signTransferPq, verifyTransferPq } from "./wallet-pq.js";
import { derivePath, seedFromEntropy, toPublicKeyBytes } from "./wallet-slip0010.js";

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function katSeed(): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_, i) => i);
}

test("pq wallet: v3 transfer preimage matches the Zig vector", () => {
  const msg = transferPreimageV3(
    2n,
    "8B7AaEZ6Dv9gSjRzGdtgBCBbJ9j7CnnHH5XKcsf7B5gD.sp",
    "745AyrpscQA7YSLD3o4FEoVSQp57eph494pwE9bigZeB.sp",
    1_000_000n,
    7n,
    2,
  );
  expect(hex(msg)).toBe(
    "5350432f7633010200000000000000022f3842374161455a3644763967536a527a47647467424342624a396a37436e6e484835584b63736637423567442e73702f37343541797270736351413759534c44336f3446456f565351703537657068343934707745396269675a65422e737040420f00000000000700000000000000",
  );
});

test("pq wallet: v3 address KATs match the specification", () => {
  const seed = katSeed();
  const pk65 = ml_dsa65.keygen(seed).publicKey;
  const hybrid = new Uint8Array(32 + pk65.length);
  hybrid.set(seed, 0);
  hybrid.set(pk65, 32);

  expect(addressV3(PQ_ALG.ed25519, seed)).toBe(
    "8B7AaEZ6Dv9gSjRzGdtgBCBbJ9j7CnnHH5XKcsf7B5gD.sp",
  );
  expect(addressV3(PQ_ALG.mldsa65, pk65)).toBe(
    "745AyrpscQA7YSLD3o4FEoVSQp57eph494pwE9bigZeB.sp",
  );
  expect(addressV3(PQ_ALG.hybridEd25519Mldsa65, hybrid)).toBe(
    "HGu5FQ9mxrbSjGHEaAHJWMV3FiuvjsNwZAixDuNkRJNS.sp",
  );
});

test("pq wallet: v3 contract address matches the Zig vector and binds the salt", () => {
  const pk = new Uint8Array(32).fill(0x09);
  const addr = contractAddressV3(PQ_ALG.ed25519, pk, "MYRT");
  expect(addr).toBe("1Am2JgpMyK9aGs4oe8kW5xQ6kr8XA5wtHRcahTvF1oSF.sp");
  expect(addr.length).toBe(47);
  // Same key, different contract name = different address (CREATE2-style).
  expect(contractAddressV3(PQ_ALG.ed25519, pk, "AUGR")).not.toBe(addr);
  // The name is length-prefixed, so suffix tricks cannot collide.
  expect(contractAddressV3(PQ_ALG.ed25519, pk, "MYRTX")).not.toBe(addr);
});

test("pq wallet: hybrid envelope signs, verifies and rejects tampering", () => {
  const seed = seedFromEntropy(new Uint8Array(16).fill(7));
  const key = derivePath(seed, 0);

  const pq = derivePqKey(key);
  const from = addressV3(PQ_ALG.hybridEd25519Mldsa65, concatPub(key, pq.publicKey));
  const to = "ALfbrwqT2HAn.sp";

  const tx = signTransferPq(key, from, to, 10n, 1n);
  expect(tx.sig_version).toBe(3);
  expect(tx.alg).toBe(PQ_ALG.hybridEd25519Mldsa65);
  expect(tx.pubkey.length).toBe((32 + pq.publicKey.length) * 2);
  expect(tx.signature.length).toBe((64 + (pq.alg === "mldsa65" ? 3309 : 4627)) * 2);
  expect(verifyTransferPq(tx)).toBe(true);

  // Deterministic: same inputs, same signature.
  const again = signTransferPq(key, from, to, 10n, 1n);
  expect(again.signature).toBe(tx.signature);

  // Breaking either half must fail.
  const brokenEd = flipHex(tx.signature, 0);
  expect(verifyTransferPq({ ...tx, signature: brokenEd })).toBe(false);
  const brokenPq = flipHex(tx.signature, 64);
  expect(verifyTransferPq({ ...tx, signature: brokenPq })).toBe(false);

  // A different chain id invalidates the signature.
  expect(verifyTransferPq(tx, 9n)).toBe(false);
});

test("pq wallet: PQ-only envelope signs and verifies", () => {
  const seed = seedFromEntropy(new Uint8Array(16).fill(9));
  const key = derivePath(seed, 0);
  const pq = derivePqKey(key);
  const from = addressV3(PQ_ALG.mldsa65, pq.publicKey);

  const tx = signTransferPq(key, from, "ALfbrwqT2HAn.sp", 5n, 2n, { mode: "pq-only" });
  expect(tx.sig_version).toBe(4);
  expect(tx.alg).toBe(PQ_ALG.mldsa65);
  expect(verifyTransferPq(tx)).toBe(true);
});

function concatPub(key: ReturnType<typeof derivePath>, pqPk: Uint8Array): Uint8Array {
  const edPk = toPublicKeyBytes(key);
  const out = new Uint8Array(edPk.length + pqPk.length);
  out.set(edPk, 0);
  out.set(pqPk, edPk.length);
  return out;
}

function flipHex(hexStr: string, byteIndex: number): string {
  const bytes = hexStr.match(/.{2}/g)!;
  const b = parseInt(bytes[byteIndex], 16) ^ 0x01;
  bytes[byteIndex] = b.toString(16).padStart(2, "0");
  return bytes.join("");
}
