import { describe, expect, test } from "bun:test";
import {
  BIP39_WORDLIST,
  entropyToMnemonicBip39,
  isValidBip39Mnemonic,
  mnemonicToEntropyBip39,
  mnemonicToSeedBip39,
} from "./bip39.js";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("bip39 (English)", () => {
  test("wordlist is the 2048-word canonical set", () => {
    expect(BIP39_WORDLIST.length).toBe(2048);
    expect(new Set(BIP39_WORDLIST).size).toBe(2048);
    expect(BIP39_WORDLIST[0]).toBe("abandon");
    expect(BIP39_WORDLIST[2047]).toBe("zoo");
  });

  test("all-zero 128-bit entropy (Trezor vector)", () => {
    const phrase = entropyToMnemonicBip39(new Uint8Array(16));
    expect(phrase).toBe(
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    );
    expect(mnemonicToEntropyBip39(phrase)).toEqual(new Uint8Array(16));
    expect(hex(mnemonicToSeedBip39(phrase, "TREZOR"))).toBe(
      "c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04",
    );
  });

  test("0x7f, 0x80 and 0xff 128-bit vectors", () => {
    expect(entropyToMnemonicBip39(new Uint8Array(16).fill(0x7f))).toBe(
      "legal winner thank year wave sausage worth useful legal winner thank yellow",
    );
    expect(entropyToMnemonicBip39(new Uint8Array(16).fill(0x80))).toBe(
      "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
    );
    expect(entropyToMnemonicBip39(new Uint8Array(16).fill(0xff))).toBe(
      "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong",
    );
  });

  test("all-zero 256-bit entropy (24 words, Trezor seed)", () => {
    const phrase = entropyToMnemonicBip39(new Uint8Array(32));
    expect(phrase.split(" ").length).toBe(24);
    expect(phrase.endsWith("abandon art")).toBe(true);
    expect(hex(mnemonicToSeedBip39(phrase, "TREZOR"))).toBe(
      "bda85446c68413707090a52022edd26a1c9462295029f2e60cd7c4f2bbd3097170af7a4d73245cafa9c3cca8d561a7c3de6f5d4a10be8ed2a5e608d68f92fcc8",
    );
  });

  test("empty passphrase matches BIP39", () => {
    const phrase = entropyToMnemonicBip39(new Uint8Array(16));
    expect(hex(mnemonicToSeedBip39(phrase))).toBe(
      "5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4",
    );
  });

  test("passphrase changes the seed but not the mnemonic", () => {
    const phrase = entropyToMnemonicBip39(new Uint8Array(16));
    const a = mnemonicToSeedBip39(phrase, "");
    const b = mnemonicToSeedBip39(phrase, "TREZOR");
    expect(hex(a)).not.toBe(hex(b));
  });

  test("invalid checksum, word and count are rejected", () => {
    expect(isValidBip39Mnemonic("abandon ".repeat(12).trim())).toBe(false);
    expect(
      isValidBip39Mnemonic(
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon nope",
      ),
    ).toBe(false);
    expect(
      isValidBip39Mnemonic(
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon",
      ),
    ).toBe(false);
    expect(() => entropyToMnemonicBip39(new Uint8Array(15))).toThrow(RangeError);
    expect(() => mnemonicToSeedBip39("abandon ".repeat(12).trim())).toThrow(/invalid BIP39/);
  });
});
