/**
 * HdWallet — high-level wallet class.
 *
 * Mirrors the Zig HdWallet API; all key derivation is deterministic.
 * Mnemonics and addresses are byte-for-byte compatible with the Zig wallet.
 */
import { derivePath, toAddressV2, toAddress, toPublicKeyBytes, seedFromEntropy } from "./wallet-slip0010.js";
import type { HdKey } from "./wallet-slip0010.js";
import type { AddressVersion } from "./wallet-slip0010.js";
import {
  entropyToMnemonic,
  entropyToMnemonicChecked,
  mnemonicToEntropyAny,
  generateEntropy,
} from "./wallet-mnemonic.js";
import {
  entropyToMnemonicBip39,
  mnemonicToEntropyBip39,
  mnemonicToSeedBip39,
} from "./bip39.js";
import { signTransaction } from "./wallet-transaction.js";
import type { SignedTx, SignOptions } from "./wallet-transaction.js";
import { addressV3, derivePqKey, PQ_ALG, signTransferPq } from "./wallet-pq.js";
import type { PqKey } from "./wallet-pq.js";

const MAX_ACCOUNTS = 64;

/**
 * How a wallet's 64-byte seed is derived from its mnemonic.
 *
 * - `legacy-sp-v1`: `HMAC-SHA512("Sierpinski seed v1", 16-byte entropy)`.
 *   Existing wallets MUST keep this; changing it changes every address.
 * - `bip39`: `PBKDF2-HMAC-SHA512(NFKD(mnemonic), "mnemonic"+passphrase, 2048)`.
 */
export type SeedFormat = "legacy-sp-v1" | "bip39";

export class HdWallet {
  readonly #entropy: Uint8Array;
  readonly #keys: Map<number, HdKey> = new Map();
  /** Derived ML-DSA keys for v3 accounts (cached: keygen is expensive). */
  readonly #pqKeys: Map<number, PqKey> = new Map();
  #nonce = 0n;
  #seedFormat: SeedFormat;
  /** Never persisted: the BIP39 passphrase is supplied at unlock time. */
  #bip39Passphrase: string;
  /** Cached derived seed (or a pre-derived seed restored from an encrypted vault). */
  #seedCache?: Uint8Array;
  /**
   * Address width for this wallet. Defaults to **v3** (44 chars + `.sp`,
   * 256-bit, algorithm-tagged, hybrid Ed25519 ‖ ML-DSA-65). Use
   * `fromEntropyVersioned(..., 1 | 2)` to create legacy/dual-accept wallets.
   */
  #addressVersion: AddressVersion = 3;

  private constructor(
    entropy: Uint8Array,
    version: AddressVersion = 3,
    seedFormat: SeedFormat = "legacy-sp-v1",
    bip39Passphrase = "",
  ) {
    this.#entropy = entropy;
    this.#addressVersion = version;
    this.#seedFormat = seedFormat;
    this.#bip39Passphrase = bip39Passphrase;
  }

  /** Address width used for derivation and signing (1 = 12 chars, 2 = 22). */
  get addressVersion(): AddressVersion {
    return this.#addressVersion;
  }

  /** Seed derivation format for this wallet. */
  get seedFormat(): SeedFormat {
    return this.#seedFormat;
  }

  get isBip39(): boolean {
    return this.#seedFormat === "bip39";
  }

  // ── Factories ───────────────────────────────────────────────────────────────

  /**
   * Create a new wallet: BIP39, **24 words (256-bit)** of entropy by default.
   *
   * 256-bit is the Sierpinski standard for new wallets: the chain is
   * post-quantum, and Grover's algorithm halves seed-search work (a 128-bit
   * seed leaves ~64-bit PQ security; 256-bit leaves ~128-bit). Pass
   * `HdWallet.generateBip39(version, 16)` for the 12-word (128-bit) option.
   */
  static generate(version: AddressVersion = 3): HdWallet {
    return HdWallet.generateBip39(version);
  }

  /** Create a new legacy-format wallet (16 words + 17th checksum). */
  static generateLegacy(version: AddressVersion = 3): HdWallet {
    return new HdWallet(generateEntropy(), version, "legacy-sp-v1");
  }

  /**
   * Create a new BIP39 wallet: **24 words (256-bit)** by default.
   * `entropyBytes` 16 → 12 words (128-bit, opt-in), 32 → 24 words (standard).
   */
  static generateBip39(
    version: AddressVersion = 3,
    entropyBytes: 16 | 20 | 24 | 28 | 32 = 32,
    passphrase = "",
  ): HdWallet {
    const entropy = crypto.getRandomValues(new Uint8Array(entropyBytes));
    return HdWallet.fromBip39Entropy(entropy, version, passphrase);
  }

  /**
   * Restore a wallet from any supported mnemonic: 16/17-word legacy (custom
   * list) or 12/15/18/21/24-word BIP39. The format is detected and recorded.
   * Returns null if no format validates.
   */
  static fromMnemonic(
    words: string[],
    version: AddressVersion = 3,
    passphrase = "",
  ): HdWallet | null {
    const legacy = mnemonicToEntropyAny(words);
    if (legacy) return new HdWallet(legacy, version, "legacy-sp-v1");
    const entropy = mnemonicToEntropyBip39(words.join(" "));
    if (entropy) return new HdWallet(entropy, version, "bip39", passphrase);
    return null;
  }

  /** Restore a BIP39 wallet explicitly (12/15/18/21/24 words). */
  static fromBip39Mnemonic(
    words: string[],
    version: AddressVersion = 3,
    passphrase = "",
  ): HdWallet | null {
    const entropy = mnemonicToEntropyBip39(words.join(" "));
    if (!entropy) return null;
    return new HdWallet(entropy, version, "bip39", passphrase);
  }

  /** Create a wallet from raw 16-byte legacy entropy. */
  static fromEntropy(entropy: Uint8Array, version: AddressVersion = 3): HdWallet {
    if (entropy.length !== 16) throw new RangeError("entropy must be 16 bytes");
    return new HdWallet(new Uint8Array(entropy), version, "legacy-sp-v1");
  }

  /** Create a wallet from raw BIP39 entropy (16/20/24/28/32 bytes). */
  static fromBip39Entropy(
    entropy: Uint8Array,
    version: AddressVersion = 3,
    passphrase = "",
  ): HdWallet {
    if (![16, 20, 24, 28, 32].includes(entropy.length)) {
      throw new RangeError("BIP39 entropy must be 16, 20, 24, 28 or 32 bytes");
    }
    return new HdWallet(new Uint8Array(entropy), version, "bip39", passphrase);
  }

  /**
   * Restore from a pre-derived 64-byte seed plus the entropy used for the
   * mnemonic display. Used by encrypted vaults so a BIP39 passphrase need not
   * be stored or re-entered on every unlock.
   */
  static fromSeed(
    seed: Uint8Array,
    entropy: Uint8Array,
    seedFormat: SeedFormat,
    version: AddressVersion = 3,
  ): HdWallet {
    if (seed.length !== 64) throw new RangeError("seed must be 64 bytes");
    const wallet = new HdWallet(new Uint8Array(entropy), version, seedFormat);
    wallet.#seedCache = new Uint8Array(seed);
    return wallet;
  }

  // ── Mnemonic ─────────────────────────────────────────────────────────────

  /** Return the wallet's mnemonic words (BIP39 or legacy according to format). */
  get mnemonicWords(): string[] {
    if (this.#seedFormat === "bip39") return entropyToMnemonicBip39(this.#entropy).split(" ");
    return entropyToMnemonic(this.#entropy);
  }

  /** Return the mnemonic as a space-separated string. */
  get mnemonic(): string {
    return this.mnemonicWords.join(" ");
  }

  /**
   * Return the recommended backup phrase: the 17-word checksummed form for
   * legacy wallets, or the BIP39 phrase (which has its own checksum).
   */
  get checkedMnemonicWords(): string[] {
    if (this.#seedFormat === "bip39") return this.mnemonicWords;
    return entropyToMnemonicChecked(this.#entropy);
  }

  /** Return the recommended backup phrase as a string. */
  get checkedMnemonic(): string {
    return this.checkedMnemonicWords.join(" ");
  }

  // ── Key/address derivation ────────────────────────────────────────────────

  #seed(): Uint8Array {
    if (this.#seedCache) return this.#seedCache;
    let seed: Uint8Array;
    if (this.#seedFormat === "bip39") {
      seed = mnemonicToSeedBip39(
        entropyToMnemonicBip39(this.#entropy),
        this.#bip39Passphrase,
      );
    } else {
      seed = seedFromEntropy(this.#entropy);
    }
    this.#seedCache = seed;
    return seed;
  }

  /** The derived 64-byte seed (a copy). Do not log or persist in plaintext. */
  get seed(): Uint8Array {
    return new Uint8Array(this.#seed());
  }

  /** Derive (and cache) the HD key for account `index`. */
  deriveAccount(index: number): HdKey {
    if (index >= MAX_ACCOUNTS) throw new RangeError(`index ${index} exceeds MAX_ACCOUNTS`);
    if (this.#keys.has(index)) return this.#keys.get(index)!;
    const seed = this.#seed();
    const key  = derivePath(seed, index);
    this.#keys.set(index, key);
    return key;
  }

  /** Derive (and cache) the ML-DSA key for account `index` (v3 wallets). */
  #pqKey(index: number): PqKey {
    const cached = this.#pqKeys.get(index);
    if (cached) return cached;
    const pq = derivePqKey(this.deriveAccount(index));
    this.#pqKeys.set(index, pq);
    return pq;
  }

  /** Full public key for an account: Ed25519 (v1/v2) or Ed25519‖ML-DSA (v3). */
  #publicKeyBytes(index: number): Uint8Array {
    const edPk = toPublicKeyBytes(this.deriveAccount(index));
    if (this.#addressVersion !== 3) return edPk;
    const pqPk = this.#pqKey(index).publicKey;
    const out = new Uint8Array(edPk.length + pqPk.length);
    out.set(edPk, 0);
    out.set(pqPk, edPk.length);
    return out;
  }

  /** Address for account `index` at this wallet's configured width. */
  #addressFor(index: number): string {
    if (this.#addressVersion === 3) {
      return addressV3(PQ_ALG.hybridEd25519Mldsa65, this.#publicKeyBytes(index));
    }
    const key = this.deriveAccount(index);
    return this.#addressVersion === 2 ? toAddressV2(key) : toAddress(key);
  }

  /** Return the .sp address for account `index`. */
  address(index: number): string {
    return this.#addressFor(index);
  }

  /** Return the hex-encoded public key for account `index`. */
  publicKey(index: number): string {
    return Array.from(this.#publicKeyBytes(index), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  // ── Signing ──────────────────────────────────────────────────────────────────

  /**
   * Sign a transfer from account `fromIndex` to `toAddress`.
   * Returns a SignedTx ready to submit to `SierpinskiClient.sendTransaction()`.
   *
   * Pass `{ version: 2, chainId }` to produce the chain-bound v2 preimage. This
   * is required whenever `to` (or the wallet's own address) is a 25-char v2
   * address: the legacy preimage is fixed at 15 bytes per address and would
   * truncate it. Without options the signature stays legacy for compatibility.
   */
  sign(fromIndex: number, to: string, amount: bigint, opts: SignOptions = {}): SignedTx {
    const key  = this.deriveAccount(fromIndex);
    const from = this.#addressFor(fromIndex);
    this.#nonce++;
    if (this.#addressVersion === 3) {
      const pq = signTransferPq(key, from, to, amount, this.#nonce, { chainId: opts.chainId });
      return {
        from: pq.from,
        to: pq.to,
        amount: pq.amount,
        nonce: pq.nonce,
        signature: pq.signature,
        pubkey: pq.pubkey,
        sig_version: pq.sig_version,
        alg: pq.alg,
      };
    }
    return signTransaction(key, from, to, amount, this.#nonce, opts);
  }

  // ── Estimation ─────────────────────────────────────────────────────────────

  /**
   * Estimate fee for a transfer (placeholder — returns a fixed fee until
   * the node exposes fee estimation via RPC).
   */
  estimateFee(_amount: bigint): bigint {
    return 1000n; // 1000 micro-SPC minimum fee
  }

  // ── Serialization ─────────────────────────────────────────────────────────

  /** Export mnemonic as newline-terminated space-separated words (wallet file format). */
  toFileString(): string {
    return this.mnemonicWords.join(" ") + "\n";
  }

  /** Parse a wallet file string back into an HdWallet (legacy or BIP39). */
  static fromFileString(content: string): HdWallet | null {
    const words = content.trim().split(/\s+/);
    return HdWallet.fromMnemonic(words);
  }
}
