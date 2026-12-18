/**
 * MPC (threshold signing) barrel — `@sierpinskichain/sdk/mpc`.
 *
 * Additive surface: single-key signing is unchanged. An MPC account signs the
 * same `SignedTx` / `SignedContractCall` shapes, so node submission and app
 * code do not branch on the account kind.
 */
export * from "./mpc-types.js";
export * from "./mpc-envelope.js";
export * from "./mpc-backup.js";
export { MpcClient } from "./mpc-client.js";
export type {
  MpcClientConfig,
  MpcCallerAuth,
  OpenSessionOptions,
  StepUpHandler,
  SignCallOptions,
  CoordinatorHealth,
} from "./mpc-client.js";
export {
  isWebAuthnAvailable,
  isPlatformAuthenticatorAvailable,
  createPrfCredential,
  getPrfOutput,
  derivePrfWrapKey,
  derivePasscodeKey,
  unwrapClientShare,
  sealedShareSecrets,
  encodeSealedShare,
  decodeSealedShare,
} from "./mpc-webauthn.js";
export type { PrfCredentialOptions, PrfCredential, SealedClientShare } from "./mpc-webauthn.js";
export {
  MpcSigner,
  createMpcSigner,
  UnavailableDeviceBackend,
  sealClientShare,
} from "./wallet-frost.js";
export type { MpcSignerConfig, Signer, FrostDeviceBackend } from "./wallet-frost.js";
export {
  signTransactionWithMpc,
  signContractCallWithMpc,
} from "./wallet-transaction.js";
