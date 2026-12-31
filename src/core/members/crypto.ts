import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { ed25519, x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { randomBytes } from '@noble/hashes/utils';
import { ObjectStore, Random, SecureStore } from '../ports';
import { EnvelopeHeader, FORMAT_VERSION, MIN_READER_VERSION, base32Encode, decodeEnvelope, encodeEnvelope, secretKeyRingKey, verifyEnvelope } from '../sync/envelope';
import { extractSegmentAfterPrefix, listAllPrefixes, sha256Hex } from '../sync/store-utils';
import type { MemberOp } from './log';

export const SECURE_KEY_DEVICE = 'device-key';
export const SECURE_KEY_BUCKET_CREDENTIAL = 'bucket-credential';
export const SECURE_KEY_RING = 'key-ring';
export const RECOVERY_RECIPIENT_ID = 'recovery';
export const MIN_BRIDGE_K = 1;
export const MAX_BRIDGE_K = 4096;

const KEY_LEN = 32;
const NONCE_LEN = 24;
const TAG_LEN = 16;
const EPOCH_LEN = 4;
const MAX_U32 = 0xffffffff;
const BASE32_UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_SEED_CHARS = 52;
const RECOVERY_CHECKSUM_CHARS = 4;
const RECOVERY_TOTAL_CHARS = RECOVERY_SEED_CHARS + RECOVERY_CHECKSUM_CHARS;

const enc = new TextEncoder();
const SEAL_INFO = enc.encode('op2p-seal-v1');
const DATA_KEY_PREFIX = enc.encode('op2p-data');
const BRIDGE_PREFIX = enc.encode('bridge');
const RECOVERY_PREFIX = enc.encode('op2p-recovery-v1');

export interface EpochSecret { epoch: number; secret: Uint8Array; }
export interface KeyRing { vaultId: string; secrets: EpochSecret[]; }
export interface BucketCredential { accessKeyId: string; secretAccessKey: string; }
export type OpenPayloadResult =
  | { ok: true; plaintext: Uint8Array }
  | { ok: false; reason: 'no-key' | 'bad-auth' };
export type OpenBlobResult =
  | { ok: true; plaintext: Uint8Array }
  | { ok: false; reason: 'no-key' | 'bad-auth' | 'hash-mismatch' | 'malformed' };
export interface RecoveryKey { code: string; publicKey: Uint8Array; seed: Uint8Array; }
export interface ParsedRecoveryKey { seed: Uint8Array; publicKey: Uint8Array; }
export interface EnvelopeSigner { readonly deviceId: string; readonly publicKey: Uint8Array; sign(bytes: Uint8Array): Uint8Array; }
export interface EpochRecipient { readonly deviceId: string; readonly publicKey: Uint8Array; }
export interface CreateEpochOptions { pluginVersion?: string; loroVersion?: string; createdAt?: number; random?: Random; }
export interface FetchedKeyRing { keyRing: KeyRing; signerDeviceId: string; }

function concat(parts: Uint8Array[], sep?: number): Uint8Array {
  let total = sep !== undefined && parts.length > 0 ? parts.length - 1 : 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    if (sep !== undefined && i > 0) out[offset++] = sep;
    out.set(parts[i], offset);
    offset += parts[i].length;
  }
  return out;
}

function u32be(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

const isValidEpoch = (epoch: number): boolean =>
  Number.isInteger(epoch) && epoch >= 1 && epoch <= MAX_U32;

function assertValidEpoch(epoch: number): void {
  if (!isValidEpoch(epoch)) throw new RangeError(`Epoch out of range [1, ${MAX_U32}]: ${epoch}`);
}

function assertKeyLen(key: Uint8Array, label: string): void {
  if (key.length !== KEY_LEN) throw new RangeError(`Expected ${KEY_LEN}-byte ${label}, got ${key.length}`);
}

function getRandomBytes(random: Random | undefined, len: number): Uint8Array {
  if (!random) return randomBytes(len);
  const bytes = new Uint8Array(random.bytes(len));
  if (bytes.length !== len) throw new Error(`Expected ${len} random bytes, got ${bytes.length}`);
  return bytes;
}

function deriveSealKey(shared: Uint8Array, ephPub: Uint8Array, recPub: Uint8Array): Uint8Array | null {
  let nonZero = 0;
  for (let i = 0; i < shared.length; i++) nonZero |= shared[i];
  if (nonZero === 0) return null;
  return hkdf(sha256, shared, concat([ephPub, recPub]), SEAL_INFO, KEY_LEN);
}

function base32DecodeSeedStrict(chars: string): Uint8Array | null {
  if (chars.length !== RECOVERY_SEED_CHARS) return null;
  const out = new Uint8Array(KEY_LEN);
  let outIdx = 0;
  let bits = 0;
  let value = 0;
  for (let i = 0; i < chars.length; i++) {
    const idx = BASE32_UPPER.indexOf(chars[i]);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out[outIdx++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return outIdx === KEY_LEN && bits === 4 && (value & 0x0f) === 0 ? out : null;
}

const recoveryChecksum = (seed: Uint8Array): string =>
  base32Encode(sha256(concat([RECOVERY_PREFIX, seed]))).slice(0, RECOVERY_CHECKSUM_CHARS).toUpperCase();

function findEpochSecret(keyRing: KeyRing, epoch: number): Uint8Array | null {
  if (!isValidEpoch(epoch)) return null;
  return keyRing.secrets.find((s) => s.epoch === epoch && s.secret.length === KEY_LEN)?.secret ?? null;
}

/** AAD for `seal`/`open`: `utf8(vaultId) || 0x00 || utf8(recipientId) || 0x00 || utf8(purpose)`. */
export function sealAad(vaultId: string, recipientId: string, purpose: string): Uint8Array {
  return concat([enc.encode(vaultId), enc.encode(recipientId), enc.encode(purpose)], 0x00);
}

/** Seals `plaintext` to a recipient Ed25519 public key (§7). */
export function seal(
  recipientEd25519Pub: Uint8Array, plaintext: Uint8Array, aad: Uint8Array, random?: Random,
): Uint8Array {
  assertKeyLen(recipientEd25519Pub, 'Ed25519 public key');
  const recipientX25519Pub = ed25519.utils.toMontgomery(recipientEd25519Pub);
  const ephemeralPriv = random ? getRandomBytes(random, KEY_LEN) : x25519.utils.randomSecretKey();
  const ephemeralPub = x25519.getPublicKey(ephemeralPriv);
  const key = deriveSealKey(x25519.getSharedSecret(ephemeralPriv, recipientX25519Pub), ephemeralPub, recipientX25519Pub);
  if (!key) throw new Error('Invalid recipient public key for X25519 key agreement');
  const nonce = getRandomBytes(random, NONCE_LEN);
  return concat([ephemeralPub, nonce, xchacha20poly1305(key, nonce, aad).encrypt(plaintext)]);
}

/** Opens bytes sealed by `seal()` using the recipient's X25519 private key. */
export function open(myX25519Priv: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array | null {
  if (myX25519Priv.length !== KEY_LEN || sealed.length < KEY_LEN + NONCE_LEN + TAG_LEN) return null;
  const ephemeralPub = sealed.subarray(0, KEY_LEN);
  const nonce = sealed.subarray(KEY_LEN, KEY_LEN + NONCE_LEN);
  try {
    const shared = x25519.getSharedSecret(myX25519Priv, ephemeralPub);
    const key = deriveSealKey(shared, ephemeralPub, x25519.getPublicKey(myX25519Priv));
    return key ? xchacha20poly1305(key, nonce, aad).decrypt(sealed.subarray(KEY_LEN + NONCE_LEN)) : null;
  } catch {
    return null;
  }
}

export const encodeKeyRing = (ring: KeyRing): Uint8Array => msgpackEncode(ring);

export function decodeKeyRing(bytes: Uint8Array): KeyRing | null {
  try {
    const raw = msgpackDecode(bytes);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.vaultId !== 'string' || !rec.vaultId || !Array.isArray(rec.secrets)) return null;
    const secrets: EpochSecret[] = [];
    for (const item of rec.secrets) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
      const e = item as Record<string, unknown>;
      if (typeof e.epoch !== 'number' || !isValidEpoch(e.epoch)) return null;
      if (!(e.secret instanceof Uint8Array) || e.secret.length !== KEY_LEN) return null;
      secrets.push({ epoch: e.epoch, secret: new Uint8Array(e.secret) });
    }
    return { vaultId: rec.vaultId, secrets };
  } catch {
    return null;
  }
}

export function cacheKeyRing(secureStore: SecureStore, ring: KeyRing): void {
  const bytes = encodeKeyRing(ring);
  secureStore.set(SECURE_KEY_RING, btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join('')));
}

export function loadKeyRing(secureStore: SecureStore): KeyRing | null {
  const raw = secureStore.get(SECURE_KEY_RING);
  if (raw === null) return null;
  try {
    return decodeKeyRing(Uint8Array.from(atob(raw.trim()), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export function saveBucketCredential(secureStore: SecureStore, cred: BucketCredential): void {
  const json = JSON.stringify({ accessKeyId: cred.accessKeyId, secretAccessKey: cred.secretAccessKey });
  secureStore.set(SECURE_KEY_BUCKET_CREDENTIAL, json);
}

export function loadBucketCredential(secureStore: SecureStore): BucketCredential | null {
  const raw = secureStore.get(SECURE_KEY_BUCKET_CREDENTIAL);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const r = parsed as Record<string, unknown>;
    if (typeof r.accessKeyId !== 'string' || !r.accessKeyId) return null;
    if (typeof r.secretAccessKey !== 'string' || !r.secretAccessKey) return null;
    return { accessKeyId: r.accessKeyId, secretAccessKey: r.secretAccessKey };
  } catch {
    return null;
  }
}

/** Derives 32-byte epoch data key: `HKDF-SHA256(secret, utf8(vaultId), "op2p-data" || u32be(epoch), 32)`. */
export function dataKey(vaultId: string, epoch: number, secret: Uint8Array): Uint8Array {
  assertValidEpoch(epoch);
  assertKeyLen(secret, 'epoch secret');
  return hkdf(sha256, secret, enc.encode(vaultId), concat([DATA_KEY_PREFIX, u32be(epoch)]), KEY_LEN);
}

/** Encrypts envelope payload: `nonce(24) || XChaCha20-Poly1305(key, nonce, plaintext, rawHeaderBytes)`. */
export function sealPayload(
  key: Uint8Array, plaintext: Uint8Array, rawHeaderBytes: Uint8Array, random?: Random,
): Uint8Array {
  assertKeyLen(key, 'data key');
  const nonce = getRandomBytes(random, NONCE_LEN);
  return concat([nonce, xchacha20poly1305(key, nonce, rawHeaderBytes).encrypt(plaintext)]);
}

export function openPayload(
  keyRing: KeyRing, epoch: number, ciphertext: Uint8Array, rawHeaderBytes: Uint8Array,
): OpenPayloadResult {
  const secret = findEpochSecret(keyRing, epoch);
  if (!secret) return { ok: false, reason: 'no-key' };
  if (ciphertext.length < NONCE_LEN + TAG_LEN) return { ok: false, reason: 'bad-auth' };
  const key = dataKey(keyRing.vaultId, epoch, secret);
  try {
    const cipher = xchacha20poly1305(key, ciphertext.subarray(0, NONCE_LEN), rawHeaderBytes);
    return { ok: true, plaintext: cipher.decrypt(ciphertext.subarray(NONCE_LEN)) };
  } catch {
    return { ok: false, reason: 'bad-auth' };
  }
}

/** Encrypts a blob: `u32be(epoch) || nonce(24) || XChaCha20-Poly1305(key, nonce, plaintext, utf8(objectKey))`. */
export function sealBlob(
  key: Uint8Array, epoch: number, plaintext: Uint8Array, objectKey: string, random?: Random,
): Uint8Array {
  assertKeyLen(key, 'data key');
  assertValidEpoch(epoch);
  const nonce = getRandomBytes(random, NONCE_LEN);
  return concat([u32be(epoch), nonce, xchacha20poly1305(key, nonce, enc.encode(objectKey)).encrypt(plaintext)]);
}

export function openBlob(
  keyRing: KeyRing, wireBytes: Uint8Array, objectKey: string, expectedSha256Hex: string,
): OpenBlobResult {
  if (wireBytes.length < EPOCH_LEN + NONCE_LEN + TAG_LEN) return { ok: false, reason: 'malformed' };
  const epoch = new DataView(wireBytes.buffer, wireBytes.byteOffset, wireBytes.byteLength).getUint32(0, false);
  if (epoch < 1) return { ok: false, reason: 'malformed' };
  const secret = findEpochSecret(keyRing, epoch);
  if (!secret) return { ok: false, reason: 'no-key' };
  const key = dataKey(keyRing.vaultId, epoch, secret);
  let plaintext: Uint8Array;
  try {
    const nonce = wireBytes.subarray(EPOCH_LEN, EPOCH_LEN + NONCE_LEN);
    plaintext = xchacha20poly1305(key, nonce, enc.encode(objectKey)).decrypt(wireBytes.subarray(EPOCH_LEN + NONCE_LEN));
  } catch {
    return { ok: false, reason: 'bad-auth' };
  }
  return sha256Hex(plaintext) === expectedSha256Hex.toLowerCase()
    ? { ok: true, plaintext }
    : { ok: false, reason: 'hash-mismatch' };
}

/** Deterministic 64-bit big-endian bridge peer ID (§4, D18) for `1 <= k <= 4096`. */
export function bridgePeer(publicKey: Uint8Array, k: number): bigint {
  if (!Number.isInteger(k) || k < MIN_BRIDGE_K || k > MAX_BRIDGE_K) {
    throw new RangeError(`Bridge peer counter k out of range [${MIN_BRIDGE_K}, ${MAX_BRIDGE_K}]: ${k}`);
  }
  const digest = sha256(concat([BRIDGE_PREFIX, publicKey, u32be(k)], 0x00));
  return new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getBigUint64(0, false);
}

/** Generates an Ed25519 recovery key as 14 hyphenated 4-char RFC 4648 Base32 groups (§11). */
export function createRecoveryKey(random?: Random): RecoveryKey {
  const seed = random ? getRandomBytes(random, KEY_LEN) : ed25519.utils.randomSecretKey();
  const raw = base32Encode(seed).toUpperCase() + recoveryChecksum(seed);
  const groups: string[] = [];
  for (let i = 0; i < RECOVERY_TOTAL_CHARS; i += 4) groups.push(raw.slice(i, i + 4));
  return { code: groups.join('-'), publicKey: ed25519.getPublicKey(seed), seed };
}

export function parseRecoveryCode(code: string): ParsedRecoveryKey | null {
  if (typeof code !== 'string') return null;
  const normalized = code.replace(/[-\s]+/g, '').toUpperCase();
  if (normalized.length !== RECOVERY_TOTAL_CHARS) return null;
  const seed = base32DecodeSeedStrict(normalized.slice(0, RECOVERY_SEED_CHARS));
  if (!seed) return null;
  const expected = recoveryChecksum(seed);
  const actual = normalized.slice(RECOVERY_SEED_CHARS);
  let diff = 0;
  for (let i = 0; i < RECOVERY_CHECKSUM_CHARS; i++) diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  return diff === 0 ? { seed, publicKey: ed25519.getPublicKey(seed) } : null;
}

/** Seals epoch `n` key ring to recipients (and optional recovery key) and returns the `secret-epoch` op (§6). */
export async function createEpoch(
  store: ObjectStore, signer: EnvelopeSigner, vaultId: string, n: number,
  keyRingSecrets: readonly EpochSecret[], recipients: readonly EpochRecipient[],
  recoveryPublicKey?: Uint8Array, opts?: CreateEpochOptions,
): Promise<MemberOp> {
  assertValidEpoch(n);
  if (!vaultId) throw new RangeError('vaultId is required');
  const secrets = keyRingSecrets.map((s) => { assertValidEpoch(s.epoch); assertKeyLen(s.secret, 'epoch secret'); return { epoch: s.epoch, secret: new Uint8Array(s.secret) }; });
  if (!secrets.some((s) => s.epoch === n)) throw new RangeError(`keyRingSecrets must include epoch ${n}`);
  const ringBytes = encodeKeyRing({ vaultId, secrets });
  const header: EnvelopeHeader = {
    kind: 'sealed-key', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION,
    pluginVersion: opts?.pluginVersion ?? '0.2.0', loroVersion: opts?.loroVersion ?? '1.21.1',
    encryption: 'sealed', vaultId, deviceId: signer.deviceId, publicKey: signer.publicKey, createdAt: opts?.createdAt ?? Date.now(),
  };
  const putSealed = (id: string, pub: Uint8Array) => store.put(secretKeyRingKey(vaultId, n, id), encodeEnvelope(header, seal(pub, ringBytes, sealAad(vaultId, id, 'key-ring'), opts?.random), (b) => signer.sign(b)));
  const recipientIds: string[] = [];
  for (const r of recipients) if (!recipientIds.includes(r.deviceId)) { await putSealed(r.deviceId, r.publicKey); recipientIds.push(r.deviceId); }
  if (recoveryPublicKey) await putSealed(RECOVERY_RECIPIENT_ID, recoveryPublicKey);
  return { type: 'secret-epoch', epoch: n, recipients: recipientIds };
}

/** Fetches and opens the highest-epoch sealed key ring for `recipientId` without caching (§6). */
export async function fetchLatestKeyRing(store: ObjectStore, vaultId: string, recipientId: string, myX25519Priv: Uint8Array): Promise<FetchedKeyRing | null> {
  if (!vaultId || !recipientId || myX25519Priv.length !== KEY_LEN) return null;
  const base = `${vaultId}/keys/secret/`;
  const dirs = (await listAllPrefixes(store, base)).map((prefix) => ({ prefix, seg: extractSegmentAfterPrefix(base, prefix) }))
    .filter((x): x is { prefix: string; seg: string } => x.seg !== null && /^\d+$/.test(x.seg))
    .map((x) => ({ prefix: x.prefix, epoch: Number.parseInt(x.seg, 10) })).filter((x) => isValidEpoch(x.epoch)).sort((a, b) => b.epoch - a.epoch);
  const aad = sealAad(vaultId, recipientId, 'key-ring');
  for (const { prefix } of dirs) {
    const raw = await store.get(`${prefix}${recipientId}`);
    if (!raw) continue;
    try {
      const dec = decodeEnvelope(raw);
      if (verifyEnvelope(dec, { expectedKind: 'sealed-key', expectedVaultId: vaultId }) !== 'ok') continue;
      const opened = open(myX25519Priv, dec.payload, aad);
      const keyRing = opened ? decodeKeyRing(opened) : null;
      if (keyRing?.vaultId === vaultId) return { keyRing, signerDeviceId: dec.header.deviceId };
    } catch { continue; }
  }
  return null;
}
