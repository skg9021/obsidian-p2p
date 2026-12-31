import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';

export const ENVELOPE_MAGIC = new Uint8Array([0x4f, 0x50, 0x32, 0x50]); // "OP2P"
export const ENVELOPE_VERSION = 1;
export const FORMAT_VERSION = 1;
export const MIN_READER_VERSION = 1;
export const VAULT_DOC_ID = 'vault';

const ED25519_PUBLIC_KEY_LEN = 32;
const ED25519_SIGNATURE_LEN = 64;
const HEADER_PREFIX_LEN = 4 + 1 + 4; // magic (4) + envelopeVersion (1) + headerLen (4)
const SIG_TRAILER_LEN = 4 + ED25519_SIGNATURE_LEN; // sigLen (4) + sig (64)
const MIN_ENVELOPE_LEN = HEADER_PREFIX_LEN + SIG_TRAILER_LEN;

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export type EnvelopeEncryption = 'data-key' | 'sealed' | 'none';

export type EnvelopeKind =
  | 'batch'
  | 'snapshot'
  | 'manifest'
  | 'member'
  | 'invite'
  | 'join-request'
  | 'grant'
  | 'sealed-key'
  | 'gc-log';

const MAX_EPOCH = 0xffffffff;

const EXPECTED_ENCRYPTION_BY_KIND: Record<EnvelopeKind, EnvelopeEncryption> = {
  batch: 'data-key',
  snapshot: 'data-key',
  manifest: 'data-key',
  member: 'data-key',
  invite: 'data-key',
  'gc-log': 'data-key',
  grant: 'sealed',
  'sealed-key': 'sealed',
  'join-request': 'none',
};

export interface BatchPart {
  docId: string;
  offset: number;
  length: number;
}

export interface EnvelopeHeader {
  kind: EnvelopeKind;
  formatVersion: number;
  minReaderVersion: number;
  pluginVersion: string;
  loroVersion: string;
  encryption: EnvelopeEncryption;
  epoch?: number;
  vaultId: string;
  deviceId: string;
  publicKey: Uint8Array;
  seq?: number;
  createdAt: number;
  parts?: BatchPart[];
  memberHeads?: string[];
  bridgeKs?: number[];
  adopts?: Record<string, number>;
}

export interface DecodedEnvelope {
  envelopeVersion: number;
  header: EnvelopeHeader;
  headerBytes: Uint8Array;
  payload: Uint8Array;
  signature: Uint8Array;
  signedBytes: Uint8Array;
}

export interface VerifyEnvelopeExpectations {
  expectedVaultId?: string;
  expectedDeviceId?: string;
  expectedKind?: EnvelopeKind;
}

export type EnvelopePayloadInput =
  | Uint8Array
  | ((rawHeaderBytes: Uint8Array) => Uint8Array);

export type VerifyEnvelopeResult = 'ok' | 'unsupported' | { invalid: string };

/**
 * RFC 4648 lowercase unpadded Base32 (`a-z2-7`).
 */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';

  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return out;
}

/**
 * Self-proving device ID: first 16 characters of RFC 4648 lowercase unpadded
 * Base32 of SHA-256(publicKey).
 */
export function deriveDeviceId(publicKey: Uint8Array): string {
  return base32Encode(sha256(publicKey)).slice(0, 16);
}

/**
 * Wire format:
 *   magic "OP2P" (4 B)
 * | u8 envelopeVersion = 1
 * | u32 BE headerLen
 * | header (msgpack)
 * | payload
 * | u32 BE sigLen
 * | Ed25519 signature (64 B)
 *
 * Signature covers `magic..payload`.
 */
export function encodeEnvelope(
  header: EnvelopeHeader,
  payload: EnvelopePayloadInput,
  sign: (bytes: Uint8Array) => Uint8Array,
): Uint8Array {
  const headerBytes = msgpackEncode(header, { ignoreUndefined: true });
  const resolvedPayload =
    typeof payload === 'function' ? payload(headerBytes.slice()) : payload;
  const signedLen = HEADER_PREFIX_LEN + headerBytes.length + resolvedPayload.length;
  const totalLen = signedLen + SIG_TRAILER_LEN;

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  out.set(ENVELOPE_MAGIC, 0);
  out[4] = ENVELOPE_VERSION;
  view.setUint32(5, headerBytes.length, false);
  out.set(headerBytes, HEADER_PREFIX_LEN);
  out.set(resolvedPayload, HEADER_PREFIX_LEN + headerBytes.length);

  const signature = sign(out.subarray(0, signedLen));
  if (signature.length !== ED25519_SIGNATURE_LEN) {
    throw new Error(
      `Expected ${ED25519_SIGNATURE_LEN}-byte Ed25519 signature, got ${signature.length}`,
    );
  }

  view.setUint32(signedLen, signature.length, false);
  out.set(signature, signedLen + 4);

  return out;
}

export function decodeEnvelope(bytes: Uint8Array): DecodedEnvelope {
  if (bytes.length < MIN_ENVELOPE_LEN) {
    throw new Error(`Envelope too short: ${bytes.length} bytes`);
  }

  for (let i = 0; i < ENVELOPE_MAGIC.length; i++) {
    if (bytes[i] !== ENVELOPE_MAGIC[i]) {
      throw new Error('Invalid envelope magic bytes');
    }
  }

  const envelopeVersion = bytes[4];
  if (envelopeVersion !== ENVELOPE_VERSION) {
    throw new Error(`Unsupported envelopeVersion: ${envelopeVersion}`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(5, false);
  const sigLenOffset = bytes.length - SIG_TRAILER_LEN;
  const payloadStart = HEADER_PREFIX_LEN + headerLen;

  if (payloadStart > sigLenOffset) {
    throw new Error(
      `Envelope header length (${headerLen}) exceeds available bytes`,
    );
  }

  const sigLen = view.getUint32(sigLenOffset, false);
  if (sigLen !== ED25519_SIGNATURE_LEN) {
    throw new Error(`Invalid signature length field: ${sigLen}`);
  }

  const headerBytes = bytes.slice(HEADER_PREFIX_LEN, payloadStart);
  const rawHeader = msgpackDecode(headerBytes);
  if (rawHeader === null || typeof rawHeader !== 'object' || Array.isArray(rawHeader)) {
    throw new Error('Envelope header must decode to an object');
  }

  const header = rawHeader as EnvelopeHeader;
  const payload = bytes.slice(payloadStart, sigLenOffset);
  const signature = bytes.slice(sigLenOffset + 4);
  const signedBytes = bytes.slice(0, sigLenOffset);

  return {
    envelopeVersion,
    header,
    headerBytes,
    payload,
    signature,
    signedBytes,
  };
}

export function verifyEnvelope(
  envelope: DecodedEnvelope,
  expectations?: VerifyEnvelopeExpectations,
): VerifyEnvelopeResult {
  const { header, signature, signedBytes } = envelope;

  if (!Number.isInteger(header.minReaderVersion) || header.minReaderVersion < 1) {
    return { invalid: 'invalid minReaderVersion' };
  }

  if (header.minReaderVersion > FORMAT_VERSION) {
    return 'unsupported';
  }

  if (
    typeof header.kind !== 'string' ||
    !Object.prototype.hasOwnProperty.call(EXPECTED_ENCRYPTION_BY_KIND, header.kind)
  ) {
    return { invalid: 'invalid envelope kind' };
  }

  if (
    header.encryption !== 'data-key' &&
    header.encryption !== 'sealed' &&
    header.encryption !== 'none'
  ) {
    return { invalid: 'invalid envelope encryption mode' };
  }

  const expectedEncryption = EXPECTED_ENCRYPTION_BY_KIND[header.kind];
  if (header.encryption !== expectedEncryption) {
    return {
      invalid: `encryption '${header.encryption}' is not allowed for kind '${header.kind}'`,
    };
  }

  if (header.encryption === 'data-key') {
    if (
      typeof header.epoch !== 'number' ||
      !Number.isInteger(header.epoch) ||
      header.epoch < 1 ||
      header.epoch > MAX_EPOCH
    ) {
      return { invalid: 'invalid or missing epoch for data-key envelope' };
    }
  } else if (header.epoch !== undefined) {
    return { invalid: `epoch must be omitted for ${header.encryption} envelope` };
  }

  if (typeof header.vaultId !== 'string' || header.vaultId.length === 0) {
    return { invalid: 'missing vaultId' };
  }

  if (!(header.publicKey instanceof Uint8Array) || header.publicKey.length !== ED25519_PUBLIC_KEY_LEN) {
    return { invalid: 'invalid publicKey' };
  }

  if (typeof header.deviceId !== 'string' || header.deviceId.length === 0) {
    return { invalid: 'missing deviceId' };
  }

  const expectedDeviceId = deriveDeviceId(header.publicKey);
  if (header.deviceId !== expectedDeviceId) {
    return { invalid: 'deviceId does not match publicKey' };
  }

  if (!(signature instanceof Uint8Array) || signature.length !== ED25519_SIGNATURE_LEN) {
    return { invalid: 'invalid signature length' };
  }

  try {
    const valid = ed25519.verify(signature, signedBytes, header.publicKey);
    if (!valid) {
      return { invalid: 'invalid Ed25519 signature' };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { invalid: `signature verification error: ${message}` };
  }

  if (expectations?.expectedKind !== undefined && header.kind !== expectations.expectedKind) {
    return { invalid: `expected ${expectations.expectedKind} envelope, got ${header.kind}` };
  }

  if (
    expectations?.expectedVaultId !== undefined &&
    header.vaultId !== expectations.expectedVaultId
  ) {
    return { invalid: 'vaultId does not match expected vault' };
  }

  if (
    expectations?.expectedDeviceId !== undefined &&
    header.deviceId !== expectations.expectedDeviceId
  ) {
    return { invalid: 'deviceId does not match key prefix' };
  }

  return 'ok';
}

// ---------------------------------------------------------------------------
// Bucket key builders & sequence parsers
// ---------------------------------------------------------------------------

const MAX_SEQ = 999_999_999_999;
const MAX_TIME_MS = 9_999_999_999_999;

export function pad12(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > MAX_SEQ) {
    throw new RangeError(`Sequence number out of range [0, ${MAX_SEQ}]: ${n}`);
  }
  return String(n).padStart(12, '0');
}

export function pad13(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > MAX_TIME_MS) {
    throw new RangeError(`Timestamp out of range [0, ${MAX_TIME_MS}]: ${n}`);
  }
  return String(n).padStart(13, '0');
}

export function parseSeq(key: string): number {
  const lastSlash = key.lastIndexOf('/');
  const segment = lastSlash === -1 ? key : key.slice(lastSlash + 1);
  if (!/^\d{12}$/.test(segment)) {
    throw new Error(`Invalid 12-digit sequence key: ${key}`);
  }
  return Number.parseInt(segment, 10);
}

export function updateKey(vaultId: string, deviceId: string, seq: number): string {
  return `${vaultId}/updates/${deviceId}/${pad12(seq)}`;
}

export function snapshotKey(vaultId: string, docId: string, sha256Hex: string): string {
  return `${vaultId}/snapshots/docs/${docId}/${sha256Hex}`;
}

export function manifestKey(vaultId: string, deviceId: string, n: number): string {
  return `${vaultId}/snapshots/manifest/${deviceId}/${pad12(n)}`;
}

export function blobKey(vaultId: string, sha256Hex: string): string {
  return `${vaultId}/blobs/${sha256Hex}`;
}

export function mirrorKey(vaultId: string, diskPath: string): string {
  const normalized = diskPath.replace(/^\/+/, '');
  return `${vaultId}/mirror/${normalized}`;
}

export function vaultJsonKey(vaultId: string): string {
  return `${vaultId}/vault.json`;
}

export function memberLogKey(vaultId: string, seq: number, hash16: string): string {
  return `${vaultId}/members/log/${pad12(seq)}-${hash16}`;
}

export function inviteKey(vaultId: string, inviteId: string): string {
  return `${vaultId}/join-requests/${inviteId}/invite`;
}

export function joinRequestKey(vaultId: string, inviteId: string): string {
  return `${vaultId}/join-requests/${inviteId}/request`;
}

export function grantKey(vaultId: string, inviteId: string, ownerDeviceId: string): string {
  return `${vaultId}/join-requests/${inviteId}/grant/${ownerDeviceId}`;
}

export function secretKeyRingKey(vaultId: string, epoch: number, recipientId: string): string {
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > MAX_SEQ) {
    throw new RangeError(`Epoch out of range [1, ${MAX_SEQ}]: ${epoch}`);
  }
  return `${vaultId}/keys/secret/${pad12(epoch)}/${recipientId}`;
}

export function gcLogKey(vaultId: string, timeMs: number, ownerDeviceId: string): string {
  return `${vaultId}/gc-log/${pad13(timeMs)}-${ownerDeviceId}`;
}
