export {
  SierpinskiClient,
  RpcResponseError,
  RpcHttpError,
  RpcNetworkError,
} from "./client.js";
export { HdWallet } from "./wallet.js";
export {
  ConfidentialWallet,
  buildTree,
  buildTransferWitness,
  buildShieldWitness,
  buildUnshieldWitness,
  sealOutputNote,
  openOutputNote,
  encodeNotePlaintext,
  decodeNotePlaintext,
  NOTE_ENCODING_VERSION,
  NOTE_PLAINTEXT_HEADER_LEN,
  MAX_MEMO_LEN,
  hashNote,
  hashNullifier,
  nullifierPublicKey,
  shieldedAddress,
  memoHash,
  randomBytes32,
  DEPTH,
  MODE_TRANSFER,
  MODE_SHIELD,
  MODE_UNSHIELD,
  MODE_PRODUCT,
} from "./confidential-wallet.js";
export type {
  MerkleTree,
  PlainNote,
  OutputNote,
  ProofRequest,
  StatementJson,
  WitnessJson,
  PoolLeaf,
  DecryptedNote,
} from "./confidential-wallet.js";
export {
  masterFromSeed,
  toPublicKeyBytes,
  sign,
  toAddress,
  toAddressV2,
  toAddressVersioned,
  pubkeyToAddressV1,
  pubkeyToAddressV2,
  addressAliases,
  addressVersionOf,
  isValidAddress,
  V2_ADDRESS_LEN,
} from "./wallet-slip0010.js";
export type { AddressAliases, AddressVersion } from "./wallet-slip0010.js";
export type { SeedFormat } from "./wallet-core.js";
export type {
  ConfidentialOpResult,
  ConfidentialPoolInfo,
  ConfidentialTransferParams,
  EnableConfidentialParams,
  NullifierStatus,
  ProofUploadResult,
  ShieldParams,
  UnshieldParams,
} from "./confidential.js";
export {
  entropyToMnemonicBip39,
  mnemonicToEntropyBip39,
  isValidBip39Mnemonic,
  mnemonicToSeedBip39,
  BIP39_WORDLIST,
  BIP39_WORD_COUNT,
  bip39WordIndex,
  BIP39_MAX_MNEMONIC_WORDS,
  BIP39_SEED_LEN,
  BIP39_PBKDF2_ROUNDS,
} from "./bip39.js";
export {
  ContractClient,
  contractCodeHash,
  toWasmBytes,
  wasmToBase64,
  abiFromWasmExports,
  extractWasmExports,
  generateTypeScriptBindings,
  parseContractAbi,
} from "./contract.js";
export { StorageClient } from "./storage.js";
export { AiClient } from "./ai.js";
export type {
  SierpinskiClientConfig,
  NodeInfo,
  Block,
  Transaction,
  BalanceResult,
  SendTxResult,
  SignedTx,
  NodeEvent,
  BlockEvent,
  TxEvent,
  SubscriptionTopic,
  EventHandler,
  UnsubscribeFn,
  RpcRequest,
  RpcResponse,
  RpcError,
  RpcBatchRequest,
  RpcBatchResult,
  EscrowMode,
  EscrowStatus,
  EscrowOutcome,
  CreateEscrowParams,
  EscrowActionParams,
  ResolveDisputeParams,
  GetEscrowParams,
  EscrowRecord,
  EscrowMutationResult,
  EscrowEvent,
  EscrowEventFilter,
  ProposalType,
  ProposalStatus,
  MultisigSigner,
  MultisigAccount,
  MultisigPendingTx,
  CreateMultisigParams,
  CreateMultisigResult,
  ProposeMultisigTxParams,
  ProposeMultisigTxResult,
  ApproveMultisigTxParams,
  ApproveMultisigTxResult,
  ExecuteMultisigTxParams,
  ExecuteMultisigTxResult,
  GetMultisigPendingTxsParams,
  CancelMultisigTxParams,
  RevokeMultisigApprovalParams,
  MultisigActionResult,
} from "./types.js";
export type { HdKey } from "./wallet.js";
export type { SignedTx as WalletSignedTx } from "./wallet.js";
export type {
  ContractClientConfig,
  DeployParams,
  DeployResult,
  CallParams,
  CallResult,
  QueryParams,
  QueryResult,
  ContractEvent,
  ContractEventFilter,
  ContractEventHandler,
  UnsubscribeFn as ContractUnsubscribeFn,
  AbiMode,
  AbiMethod,
  ContractAbi,
  WasmExportKind,
  WasmExportEntry,
  BindingGenerationOptions,
  ContractCallAuth,
  ContractCallParams,
  ContractCallResult,
  ContractInfo,
  ContractQueryParams,
  ContractQueryResult,
  ContractWasmInput,
  WasmDeployParams,
  WasmDeployResult,
} from "./contract.js";
export type {
  StorageClientConfig,
  GetStorageInfoParams,
  StorageProviderInfo,
  RespondStorageChallengeParams,
  RespondStorageChallengeResult,
  StorageStats,
  UploadFileParams,
  UploadFileResult,
  DownloadFileParams,
  DownloadFileResult,
  PinFileParams,
  PinFileResult,
  RetrievalProofParams,
  RetrievalProofResult,
  EstimateStorageCostParams,
  EstimateStorageCostResult,
} from "./storage.js";
export type {
  AiClientConfig,
  FraudScoreResult,
  TrustEconomyResult,
  McpStatusResult,
  McpRestartResult,
  AiModel,
  AiModelListResult,
  LoadModelParams,
  LoadModelResult,
  UnloadModelParams,
  UnloadModelResult,
  InferParams,
  InferResult,
} from "./ai.js";
export { TokenClient, tokenClient } from "./token.js";
export type { TokenInfo } from "./token.js";
export { KvStore } from "./kv.js";
export {
  signContractCall,
  signContractCallWithWallet,
  signTransactionWithMpc,
  signContractCallWithMpc,
  contractCallSigningMessage,
  signingBytes,
  signingBytesV2,
  signTransaction,
  verifyTransaction,
  signCallerAuth,
  toHex,
  fromHex,
} from "./wallet-transaction.js";
export type { SignedContractCall, SignedCallerAuth, SignOptions } from "./wallet-transaction.js";
export {
  SIG_VERSION_LEGACY,
  SIG_VERSION_V2,
  SIG_VERSION_V3,
  SIG_VERSION_V4,
  DOMAIN_PREFIX,
  DOMAIN_PREFIX_V3,
  DomainTag,
  transferPreimage,
  tokenTransferPreimage,
  callerAuthPreimage,
  transferPreimageV3,
  tokenTransferPreimageV3,
  callerAuthPreimageV3,
  callerAuthSigningBytesLegacy,
  mpcThresholdPreimage,
  issuerIdFromPublicKey,
} from "./domain.js";
export type { SigVersion, PqSigVersion } from "./domain.js";

// ── Post-quantum signing ─────────────────────────────────────────────────────
export {
  PQ_ALG,
  V3_ADDRESS_LEN,
  V3_FULL_LEN,
  addressV3,
  contractAddressV3,
  isV3Address,
  derivePqKey,
  pqSign,
  pqVerify,
  signTransferPq,
  verifyTransferPq,
} from "./wallet-pq.js";
export type { PqAlg, PqKey, PqSignedTx, PqSignOptions } from "./wallet-pq.js";

// ── MPC (threshold signing) ──────────────────────────────────────────────────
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
  MpcError,
  isMpcError,
  asMpcError,
  normalizeMpcErrorCode,
  MPC_ERROR_CODES,
  MPC_ERROR_STATUS,
  MPC_SIGN_KINDS,
  MPC_STEP_UP_MODES,
  MAX_SIGNERS,
} from "./mpc-types.js";
export type {
  MpcErrorCode,
  SignKind,
  StepUpMode,
  TransferPayload,
  TokenTransferPayload,
  ContractCallPayload,
  TreasuryExecPayload,
  SignPayload,
  SignBinding,
  SessionClaim,
  RequestThreshold,
  SignRequestEnvelope,
  SignResult,
  AccountKind,
  MpcAccount,
  MpcSession,
} from "./mpc-types.js";
export {
  envelopePreimage,
  computeBindingHash,
  withBinding,
  assertClientBinding,
  transferEnvelope,
  tokenTransferEnvelope,
  contractCallEnvelope,
  treasuryExecEnvelope,
  randomRequestId,
} from "./mpc-envelope.js";
export type { EnvelopeDefaults } from "./mpc-envelope.js";
export {
  deriveBackupKey,
  sealBytes,
  openBytes,
  exportShareBackup,
  importShareBackup,
  verifyShareBackup,
  rotateBackupMnemonic,
  createBackupSet,
  verifyBackupSet,
  encodeBackupSet,
  decodeBackupSet,
  shareAad,
  BACKUP_VERSION,
} from "./mpc-backup.js";
export type {
  EncryptedShareBlob,
  ShareBackup,
  ShareBackupMeta,
  BackupSet,
} from "./mpc-backup.js";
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
export type {
  PrfCredentialOptions,
  PrfCredential,
  SealedClientShare,
} from "./mpc-webauthn.js";
export {
  MpcSigner,
  createMpcSigner,
  UnavailableDeviceBackend,
  sealClientShare,
} from "./wallet-frost.js";
export type { MpcSignerConfig, Signer, FrostDeviceBackend } from "./wallet-frost.js";

// ── Legacy (v1 → v2) migration planner/journal ──────────────────────────────
export {
  amountAfterFee,
  contractCallMessage,
  journalProgress,
  markStep,
  nativeMigrationPreimage,
  newJournal,
  planMigration,
  resumeJournal,
  stepKey,
  tokenTransferArgs,
  transferFee,
  DEFAULT_FEE_BP,
  V1_ADDRESS_LEN,
  V2_FULL_LEN,
} from "./legacy-migration.js";
export type {
  JournalStep,
  MigrationInput,
  MigrationJournal,
  MigrationPlan,
  MigrationStep,
  StepKind,
  StepStatus,
  TokenHolding,
} from "./legacy-migration.js";

export {
  V3_FULL_LEN as PQ_MIGRATION_V3_FULL_LEN,
  planPqMigration,
  newPqJournal,
  resumePqJournal,
  markPqStep,
  pqJournalProgress,
  pqStepKey,
} from "./pq-migration.js";
export type {
  PqJournalStep,
  PqMigrationInput,
  PqMigrationJournal,
  PqMigrationPlan,
  PqMigrationStep,
  PqStepKind,
} from "./pq-migration.js";
export { pqAccountAddress, signContractCallPq, signCallerAuthPq } from "./wallet-pq.js";
export type { PqAccount, PqSignedContractCall } from "./wallet-pq.js";

export {
  KEM_WRAP_VERSION,
  KEM_ID_MLKEM768,
  EK_LEN as KEM_EK_LEN,
  CT_LEN as KEM_CT_LEN,
  OVERHEAD as KEM_OVERHEAD,
  generateKemKeyPair,
  wrapSecret,
  unwrapSecret,
  rewrapSecret,
  envelopePlaintextLen as kemEnvelopePlaintextLen,
  envelopeLen as kemEnvelopeLen,
  bytesToBase64,
  base64ToBytes,
} from "./kem-wrap.js";
export type { KemKeyPair } from "./kem-wrap.js";

export {
  AppStateClient,
  createSessionStatement,
  newOpId,
  submitWithRetry,
} from "./app-state.js";
export type {
  AppStateClientConfig,
  AppRole,
  AppSession,
  AppEntry,
  AppCreateResult,
  AppPutResult,
  AppRootResult,
  AppMutationResult,
} from "./app-state.js";
export {
  APP_KEY_LEN,
  GRANT_PLAINTEXT_LEN,
  GRANT_ENVELOPE_LEN,
  GRANT_COMMITMENT_DOMAIN,
  sealAppGrant,
  openAppGrant,
  appGrantCommitment,
  appGrantCommitmentHex,
} from "./app-grant.js";
export type { AppGrantBinding, AppGrantOpening } from "./app-grant.js";
export {
  SiteClient,
  buildManifest,
  manifestFromDir,
  uploadSite,
  uploadBlobs,
  contentTypeFor,
  hashBytes,
  sitePathFor,
  siteHost,
  isValidSiteName,
  siteAddress,
  siteAddressFromPrincipal,
  addressToPrincipal,
  isV3SpAddress,
  normalizeRoutes,
  routesFromFile,
  domainTxtRecord,
  DEFAULT_ENTRY,
  PERIOD_SECS,
  MAX_PERIODS,
  SITE_ADDRESS_DOMAIN,
  SITE_ADDRESS_LEN,
  ADDR_U64_V3_DOMAIN,
} from "./site.js";
export type {
  Manifest,
  ManifestFile,
  SiteRecord,
  SitePublishParams,
  SitePublishResult,
  SiteRenewParams,
  SiteClientOptions,
  BuiltSite,
  UploadOptions,
  UploadStats,
  Routes,
  RedirectTarget,
  RouteRedirect,
  DomainTxtRecord,
  SitePrepareParams,
  PreparedSiteOp,
} from "./site.js";

export {
  MAX_GRANT_LIFETIME_MS,
  delegatePubkeyHash,
  contractDelegateCallMessage,
  encodeDelegateGrantOp,
  encodeDelegateRevokeOp,
  deriveGrantId,
} from "./delegates.js";
export type { DelegateGrantInput } from "./delegates.js";
