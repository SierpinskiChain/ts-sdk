export {
  defaultK,
  placementFor,
  shardId,
  objectId,
  type PlacementNode,
} from "./placement.js";

export {
  gfMul,
  gfInv,
  xpow,
  encodeShards,
  decodeShards,
  encodeObject,
  decodeObject,
  shardSizeFor,
  type IndexedShard,
  type EncodedObject,
} from "./erasure.js";

export {
  OBJECT_ENVELOPE_VERSION,
  OBJECT_KEY_INFO,
  OBJECT_ENVELOPE_HEADER_BYTES,
  deriveObjectKey,
  encryptObject,
  decryptObject,
  looksLikeObjectEnvelope,
} from "./crypto.js";

export {
  StorageV2,
  StorageV2Error,
  parseHolders,
  mapStorageError,
  reconstructObject,
  WHOLE_OBJECT_MAX_BYTES,
  DEFAULT_ERASURE_K,
  DEFAULT_ERASURE_P,
  type StorageV2ErrorCode,
  type StorageV2PutOptions,
  type StorageRef,
  type StorageV2Head,
  type StorageV2Quota,
  type StorageV2Provider,
} from "./client.js";
