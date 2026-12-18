/**
 * Mnemonic encoding/decoding.
 * 16 random bytes → 16 words (one word per byte, index into WORD_LIST).
 * Fully interoperable with the Zig wallet implementation.
 *
 * P18-T13: the legacy 16-word form has no redundancy, so a single mistyped
 * word silently restores a *different* wallet. `entropyToMnemonicChecked`
 * appends a 17th checksum word (Blake3 over a domain separator + entropy) and
 * `mnemonicToEntropyAny` verifies it. 16-word mnemonics remain accepted.
 */
import { blake3 } from "@noble/hashes/blake3";
import {
  WORD_LIST,
  MNEMONIC_WORDS,
  MNEMONIC_WORDS_CHECKED,
  ENTROPY_BYTES,
  wordIndex,
} from "./wallet-wordlist.js";

const CHECK_DOMAIN = new TextEncoder().encode("sp-mnemonic-check/1");

/** Encode 16 bytes of entropy as 16 mnemonic words. */
export function entropyToMnemonic(entropy: Uint8Array): string[] {
  if (entropy.length !== ENTROPY_BYTES) {
    throw new RangeError(`entropy must be ${ENTROPY_BYTES} bytes, got ${entropy.length}`);
  }
  return Array.from(entropy, (b) => WORD_LIST[b] as string);
}

/**
 * Decode 16 mnemonic words back to 16 bytes of entropy.
 * Returns null if any word is not in the list.
 */
export function mnemonicToEntropy(words: string[]): Uint8Array | null {
  if (words.length !== MNEMONIC_WORDS) return null;
  const entropy = new Uint8Array(ENTROPY_BYTES);
  for (let i = 0; i < MNEMONIC_WORDS; i++) {
    const idx = wordIndex(words[i] ?? "");
    if (idx < 0) return null;
    entropy[i] = idx;
  }
  return entropy;
}

/** Deterministic checksum word for `entropy` (must match the Zig wallet). */
export function mnemonicChecksumWord(entropy: Uint8Array): string {
  if (entropy.length !== ENTROPY_BYTES) {
    throw new RangeError(`entropy must be ${ENTROPY_BYTES} bytes, got ${entropy.length}`);
  }
  const input = new Uint8Array(CHECK_DOMAIN.length + ENTROPY_BYTES);
  input.set(CHECK_DOMAIN, 0);
  input.set(entropy, CHECK_DOMAIN.length);
  const digest = blake3(input);
  return WORD_LIST[digest[0]!] as string;
}

/** Encode 16 bytes of entropy as 17 words: 16 legacy words plus a checksum. */
export function entropyToMnemonicChecked(entropy: Uint8Array): string[] {
  return [...entropyToMnemonic(entropy), mnemonicChecksumWord(entropy)];
}

/**
 * Decode a mnemonic of either 16 (legacy) or 17 (checksummed) words.
 * Returns null on an unknown word or a checksum mismatch.
 */
export function mnemonicToEntropyAny(words: string[]): Uint8Array | null {
  if (words.length !== MNEMONIC_WORDS && words.length !== MNEMONIC_WORDS_CHECKED) {
    return null;
  }
  const entropy = mnemonicToEntropy(words.slice(0, MNEMONIC_WORDS));
  if (!entropy) return null;
  if (words.length === MNEMONIC_WORDS_CHECKED) {
    if (mnemonicChecksumWord(entropy) !== words[MNEMONIC_WORDS]) return null;
  }
  return entropy;
}

/** Generate 16 bytes of random entropy using the platform CSPRNG. */
export function generateEntropy(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(ENTROPY_BYTES));
}
