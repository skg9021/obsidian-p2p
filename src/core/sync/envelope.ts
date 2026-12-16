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

export type EnvelopeKind = 'batch' | 'snapshot' | 'manifest';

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
  encrypted: false;
  vaultId: string;
  deviceId: string;
  publicKey: Uint8Array;
  seq?: number;
  createdAt: number;
  parts?: BatchPart[];
}

export interface DecodedEnvelope {
  envelopeVersion: number;
  header: EnvelopeHeader;
  payload: Uint8Array;
  signature: Uint8Array;
  signedBytes: Uint8Array;
}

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
  payload: Uint8Array,
  sign: (bytes: Uint8Array) => Uint8Array,
): Uint8Array {
  const headerBytes = msgpackEncode(header, { ignoreUndefined: true });
  const signedLen = HEADER_PREFIX_LEN + headerBytes.length + payload.length;
  const totalLen = signedLen + SIG_TRAILER_LEN;

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  out.set(ENVELOPE_MAGIC, 0);
  out[4] = ENVELOPE_VERSION;
  view.setUint32(5, headerBytes.length, false);
  out.set(headerBytes, HEADER_PREFIX_LEN);
  out.set(payload, HEADER_PREFIX_LEN + headerBytes.length);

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

  const headerBytes = bytes.subarray(HEADER_PREFIX_LEN, payloadStart);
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
    payload,
    signature,
    signedBytes,
  };
}

export function verifyEnvelope(envelope: DecodedEnvelope): VerifyEnvelopeResult {
  const { header, payload, signature, signedBytes } = envelope;

  if (!Number.isInteger(header.minReaderVersion) || header.minReaderVersion < 1) {
    return { invalid: 'invalid minReaderVersion' };
  }

  if (header.minReaderVersion > FORMAT_VERSION) {
    return 'unsupported';
  }

  if (header.kind !== 'batch' && header.kind !== 'snapshot' && header.kind !== 'manifest') {
    return { invalid: 'invalid envelope kind' };
  }

  if (header.encrypted !== false) {
    return { invalid: 'encrypted envelopes are not supported in R1' };
  }

  if (typeof header.vaultId !== 'string' || header.vaultId.length === 0) {
    return { invalid: 'missing vaultId' };
  }

  if (header.parts !== undefined) {
    if (!Array.isArray(header.parts)) {
      return { invalid: 'invalid parts field' };
    }
    for (const part of header.parts) {
      if (
        part === null ||
        typeof part !== 'object' ||
        typeof part.docId !== 'string' ||
        part.docId.length === 0 ||
        !Number.isInteger(part.offset) ||
        part.offset < 0 ||
        !Number.isInteger(part.length) ||
        part.length < 0 ||
        part.offset + part.length > payload.length
      ) {
        return { invalid: 'invalid batch part bounds' };
      }
    }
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

  return 'ok';
}

// ---------------------------------------------------------------------------
// Bucket key builders & sequence parsers
// ---------------------------------------------------------------------------

const MAX_SEQ = 999_999_999_999;

export function pad12(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > MAX_SEQ) {
    throw new RangeError(`Sequence number out of range [0, ${MAX_SEQ}]: ${n}`);
  }
  return String(n).padStart(12, '0');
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
