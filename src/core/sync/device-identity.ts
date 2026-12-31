import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { Random, SecureStore } from '../ports';
import { deriveDeviceId } from './envelope';

const PRIVATE_KEY_LEN = 32;
const DEVICE_KEY_STORAGE_KEY = 'device-key';
const MAIN_PEER_PREFIX = new TextEncoder().encode('main');

export interface DeviceIdentity {
  readonly deviceId: string;
  readonly publicKey: Uint8Array;
  readonly mainPeer: bigint;
  sign(bytes: Uint8Array): Uint8Array;
  x25519PrivateKey(): Uint8Array;
  fingerprint(): string;
}

export function formatFingerprint(deviceId: string): string {
  const upper = deviceId.slice(0, 12).toUpperCase();
  return `${upper.slice(0, 4)}-${upper.slice(4, 8)}-${upper.slice(8, 12)}`;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function hexToBytes(hex: string): Uint8Array | null {
  const trimmed = hex.trim();
  if (trimmed.length !== PRIVATE_KEY_LEN * 2 || !/^[0-9a-fA-F]+$/.test(trimmed)) {
    return null;
  }
  const out = new Uint8Array(PRIVATE_KEY_LEN);
  for (let i = 0; i < PRIVATE_KEY_LEN; i++) {
    out[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Deterministic Loro peer ID derived from the device's Ed25519 public key:
 * `u64(sha256("main" || 0x00 || publicKey))` (big-endian).
 */
export function deriveMainPeer(publicKey: Uint8Array): bigint {
  const input = new Uint8Array(MAIN_PEER_PREFIX.length + 1 + publicKey.length);
  input.set(MAIN_PEER_PREFIX, 0);
  input[MAIN_PEER_PREFIX.length] = 0x00;
  input.set(publicKey, MAIN_PEER_PREFIX.length + 1);

  const digest = sha256(input);
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  return view.getBigUint64(0, false);
}

/**
 * Loads an existing Ed25519 device key from vault-scoped `SecureStore` under
 * `'device-key'` or generates and persists a new one.
 *
 * Self-proving device ID: `base32(sha256(publicKey))[0..16]`.
 */
export function loadOrCreate(
  secureStore: SecureStore,
  random?: Random,
): DeviceIdentity {
  const stored = secureStore.get(DEVICE_KEY_STORAGE_KEY);

  let privateKey = stored !== null ? hexToBytes(stored) : null;
  if (!privateKey) {
    privateKey = random ? new Uint8Array(random.bytes(PRIVATE_KEY_LEN)) : ed25519.utils.randomPrivateKey();
    if (privateKey.length !== PRIVATE_KEY_LEN) {
      throw new Error(`Expected ${PRIVATE_KEY_LEN}-byte private key, got ${privateKey.length}`);
    }
    secureStore.set(DEVICE_KEY_STORAGE_KEY, bytesToHex(privateKey));
  }

  const keyCopy = new Uint8Array(privateKey);
  const publicKey = ed25519.getPublicKey(keyCopy);
  const deviceId = deriveDeviceId(publicKey);
  const mainPeer = deriveMainPeer(publicKey);

  return {
    deviceId,
    publicKey,
    mainPeer,
    sign(bytes: Uint8Array): Uint8Array {
      return ed25519.sign(bytes, keyCopy);
    },
    x25519PrivateKey(): Uint8Array {
      return ed25519.utils.toMontgomerySecret(keyCopy);
    },
    fingerprint(): string {
      return formatFingerprint(deviceId);
    },
  };
}
