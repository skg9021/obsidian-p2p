import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { Random, SecureStore } from '../ports';
import { deriveDeviceId } from './envelope';

const PRIVATE_KEY_LEN = 32;
const MAIN_PEER_PREFIX = new TextEncoder().encode('main');

export interface DeviceIdentity {
  readonly deviceId: string;
  readonly publicKey: Uint8Array;
  readonly mainPeer: bigint;
  sign(bytes: Uint8Array): Uint8Array;
}

export function deviceKeyStorageKey(vaultId: string): string {
  return `p2p-device-key-${vaultId}`;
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
 * Loads an existing Ed25519 device key from `SecureStore` (scoped by
 * `p2p-device-key-<vaultId>`) or generates and persists a new one.
 *
 * Self-proving device ID: `base32(sha256(publicKey))[0..16]`.
 * No `rotate()` or `secretKey` in R1.
 */
export function loadOrCreate(
  secureStore: SecureStore,
  vaultId: string,
  random?: Random,
): DeviceIdentity {
  const storageKey = deviceKeyStorageKey(vaultId);
  const stored = secureStore.get(storageKey);

  let privateKey = stored !== null ? hexToBytes(stored) : null;
  if (!privateKey) {
    privateKey = random ? new Uint8Array(random.bytes(PRIVATE_KEY_LEN)) : ed25519.utils.randomPrivateKey();
    if (privateKey.length !== PRIVATE_KEY_LEN) {
      throw new Error(`Expected ${PRIVATE_KEY_LEN}-byte private key, got ${privateKey.length}`);
    }
    secureStore.set(storageKey, bytesToHex(privateKey));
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
  };
}
