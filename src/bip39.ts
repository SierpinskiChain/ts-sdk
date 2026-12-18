/**
 * BIP39 mnemonic and seed derivation (English wordlist).
 *
 * Phase 1 of `docs/mnemonic-design.md`: a pure module, not yet wired into the
 * default wallet flow. Existing wallets keep the legacy derivation
 * (`seedFromEntropy` in wallet-slip0010.ts); do not mix the two.
 *
 * BIP39 seed = PBKDF2-HMAC-SHA512(NFKD(mnemonic), "mnemonic" + NFKD(passphrase),
 * 2048 rounds, 64 bytes). The optional passphrase is never stored.
 */
import { pbkdf2 } from "@noble/hashes/pbkdf2";
import { sha256 } from "@noble/hashes/sha256";
import { sha512 } from "@noble/hashes/sha512";
import { BIP39_WORDLIST, bip39WordIndex } from "./bip39-wordlist.js";

export { BIP39_WORDLIST, BIP39_WORD_COUNT, bip39WordIndex } from "./bip39-wordlist.js";

export const BIP39_MAX_MNEMONIC_WORDS = 24;
export const BIP39_SEED_LEN = 64;
export const BIP39_PBKDF2_ROUNDS = 2048;

const VALID_ENTROPY_BYTES = new Set([16, 20, 24, 28, 32]);
const VALID_WORD_COUNTS = new Set([12, 15, 18, 21, 24]);

function readBits(bytes: Uint8Array, start: number, count: number): number {
  let value = 0;
  for (let i = 0; i < count; i++) {
    const pos = start + i;
    value = (value << 1) | ((bytes[pos >> 3]! >> (7 - (pos & 7))) & 1);
  }
  return value;
}

function writeBits(bytes: Uint8Array, start: number, count: number, value: number): void {
  for (let i = 0; i < count; i++) {
    const bit = (value >> (count - 1 - i)) & 1;
    if (bit) {
      const pos = start + i;
      bytes[pos >> 3]! |= 1 << (7 - (pos & 7));
    }
  }
}

/** Encode entropy (16/20/24/28/32 bytes) as a BIP39 English mnemonic. */
export function entropyToMnemonicBip39(entropy: Uint8Array): string {
  if (!VALID_ENTROPY_BYTES.has(entropy.length)) {
    throw new RangeError(`entropy must be 16, 20, 24, 28 or 32 bytes, got ${entropy.length}`);
  }
  const entBits = entropy.length * 8;
  const csBits = entBits / 32;
  const wordCount = (entBits + csBits) / 11;

  const checksum = sha256(entropy);
  const bits = new Uint8Array(entropy.length + 1);
  bits.set(entropy);
  bits[entropy.length] = checksum[0]!;

  const words: string[] = [];
  for (let i = 0; i < wordCount; i++) {
    words.push(BIP39_WORDLIST[readBits(bits, i * 11, 11)]!);
  }
  return words.join(" ");
}

/** Decode a BIP39 English mnemonic, verifying the checksum. Returns null on failure. */
export function mnemonicToEntropyBip39(mnemonic: string): Uint8Array | null {
  const words = mnemonic.trim().split(/\s+/).filter(Boolean);
  if (!VALID_WORD_COUNTS.has(words.length)) return null;

  const totalBits = words.length * 11;
  const entBits = (totalBits * 32) / 33;
  const csBits = totalBits - entBits;
  const entBytes = entBits / 8;

  const bits = new Uint8Array(Math.ceil(totalBits / 8));
  for (let i = 0; i < words.length; i++) {
    const idx = bip39WordIndex(words[i]!);
    if (idx < 0) return null;
    writeBits(bits, i * 11, 11, idx);
  }

  const entropy = bits.slice(0, entBytes);
  const hash = sha256(entropy);
  for (let i = 0; i < csBits; i++) {
    const expected = (hash[0]! >> (7 - i)) & 1;
    const actual = (bits[entBytes]! >> (7 - i)) & 1;
    if (expected !== actual) return null;
  }
  return entropy;
}

export function isValidBip39Mnemonic(mnemonic: string): boolean {
  return mnemonicToEntropyBip39(mnemonic) !== null;
}

/**
 * BIP39 seed. The mnemonic is validated first; the passphrase is optional and
 * never stored. Non-ASCII input is NFKD-normalised per BIP39.
 */
export function mnemonicToSeedBip39(mnemonic: string, passphrase = ""): Uint8Array {
  const entropy = mnemonicToEntropyBip39(mnemonic);
  if (!entropy) throw new Error("invalid BIP39 mnemonic (unknown word or checksum mismatch)");
  const password = new TextEncoder().encode(mnemonic.normalize("NFKD"));
  const salt = new TextEncoder().encode(`mnemonic${passphrase}`.normalize("NFKD"));
  return pbkdf2(sha512, password, salt, { c: BIP39_PBKDF2_ROUNDS, dkLen: BIP39_SEED_LEN });
}
