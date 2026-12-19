import { describe, expect, test } from "bun:test";
import { HdWallet } from "./wallet-core.js";
import { entropyToMnemonic } from "./wallet-mnemonic.js";

// Legacy vector captured before the seed-format tag was added.
const LEGACY_ENTROPY = new Uint8Array([...Array(16).keys()]);
const LEGACY_ADDRESS = "5Y1Py6PJwFTxBZCwwCZrJM.sp";

const BIP39_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const BIP39_EMPTY_ADDRESS = "7uuENZNytLPEKBh9A84FgS.sp";
const BIP39_TREZOR_ADDRESS = "3z6SpmTQhEmnas5M4TQGPV.sp";

describe("wallet seed formats", () => {
  test("legacy derivation is unchanged by the seed-format tag", () => {
    const fromEntropy = HdWallet.fromEntropy(LEGACY_ENTROPY, 2);
    expect(fromEntropy.seedFormat).toBe("legacy-sp-v1");
    expect(fromEntropy.address(0)).toBe(LEGACY_ADDRESS);

    const restored = HdWallet.fromMnemonic(entropyToMnemonic(LEGACY_ENTROPY), 2);
    expect(restored).not.toBeNull();
    expect(restored!.seedFormat).toBe("legacy-sp-v1");
    expect(restored!.address(0)).toBe(LEGACY_ADDRESS);
  });

  test("BIP39 wallet derives from the BIP39 seed", () => {
    const wallet = HdWallet.fromBip39Mnemonic(BIP39_PHRASE.split(" "), 2);
    expect(wallet).not.toBeNull();
    expect(wallet!.seedFormat).toBe("bip39");
    expect(wallet!.isBip39).toBe(true);
    expect(wallet!.mnemonicWords).toEqual(BIP39_PHRASE.split(" "));
    expect(wallet!.checkedMnemonic).toBe(BIP39_PHRASE);
    expect(wallet!.address(0)).toBe(BIP39_EMPTY_ADDRESS);
  });

  test("BIP39 passphrase changes the seed and the address", () => {
    const wallet = HdWallet.fromBip39Mnemonic(BIP39_PHRASE.split(" "), 2, "TREZOR");
    expect(wallet!.address(0)).toBe(BIP39_TREZOR_ADDRESS);
  });

  test("fromMnemonic auto-detects legacy and BIP39", () => {
    expect(HdWallet.fromMnemonic(entropyToMnemonic(LEGACY_ENTROPY))!.seedFormat).toBe(
      "legacy-sp-v1",
    );
    expect(HdWallet.fromMnemonic(BIP39_PHRASE.split(" "))!.seedFormat).toBe("bip39");
    expect(HdWallet.fromMnemonic(["not", "a", "mnemonic"])).toBeNull();
  });

  test("wallet-file round trip preserves the BIP39 format", () => {
    const wallet = HdWallet.fromBip39Mnemonic(BIP39_PHRASE.split(" "))!;
    const restored = HdWallet.fromFileString(wallet.toFileString());
    expect(restored).not.toBeNull();
    expect(restored!.seedFormat).toBe("bip39");
    expect(restored!.address(0)).toBe(wallet.address(0));
  });

  test("generate() defaults to BIP39 24 words (256-bit); generateLegacy() stays legacy", () => {
    const wallet = HdWallet.generate();
    expect(wallet.seedFormat).toBe("bip39");
    expect(wallet.mnemonicWords.length).toBe(24);
    expect(wallet.checkedMnemonic).toBe(wallet.mnemonic);
    // The 24 words round-trip through the BIP39 checksum.
    expect(HdWallet.fromMnemonic(wallet.mnemonicWords)?.address(0)).toBe(wallet.address(0));

    // 12 words (128-bit) stays available as an explicit opt-in.
    const lite = HdWallet.generateBip39(3, 16);
    expect(lite.mnemonicWords.length).toBe(12);
    expect(HdWallet.fromMnemonic(lite.mnemonicWords)?.address(0)).toBe(lite.address(0));

    const legacy = HdWallet.generateLegacy();
    expect(legacy.seedFormat).toBe("legacy-sp-v1");
    expect(legacy.mnemonicWords.length).toBe(16);
    expect(legacy.checkedMnemonicWords.length).toBe(17);
  });

  test("fromSeed reproduces the derived account without the passphrase", () => {
    const wallet = HdWallet.fromBip39Mnemonic(BIP39_PHRASE.split(" "))!;
    const restored = HdWallet.fromSeed(wallet.seed, new Uint8Array(16), "bip39");
    expect(restored.address(0)).toBe(wallet.address(0));
  });
});
