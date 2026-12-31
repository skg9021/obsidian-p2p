import { ed25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { Random, SecureStore } from '../../src/core/ports';
import { deriveMainPeer } from '../../src/core/sync/device-identity';
import { sha256Hex } from '../../src/core/sync/store-utils';
import {
  KeyRing, MAX_BRIDGE_K, MIN_BRIDGE_K, SECURE_KEY_BUCKET_CREDENTIAL, SECURE_KEY_DEVICE, SECURE_KEY_RING,
  bridgePeer, cacheKeyRing, createRecoveryKey, dataKey, loadBucketCredential, loadKeyRing,
  open, openBlob, openPayload, parseRecoveryCode, saveBucketCredential, seal, sealAad, sealBlob, sealPayload,
} from '../../src/core/members/crypto';

const enc = new TextEncoder();

function makeRandom(seedStart = 1): Random {
  let next = seedStart;
  return { bytes: (n) => Uint8Array.from({ length: n }, () => (next++ * 37) & 0xff) };
}

function makeSecureStore(): SecureStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, get: (k) => map.get(k) ?? null, set: (k, v) => void map.set(k, v), delete: (k) => void map.delete(k) };
}

function makeEdKeyPair(fill: number) {
  const seed = new Uint8Array(32).fill(fill);
  return { seed, publicKey: ed25519.getPublicKey(seed), x25519Priv: ed25519.utils.toMontgomerySecret(seed) };
}

describe('members/crypto', () => {
  it('seal/open round-trips and rejects wrong recipient, tamper, AAD mismatch, and low-order keys', () => {
    const alice = makeEdKeyPair(11);
    const bob = makeEdKeyPair(22);
    const aad = sealAad('vault-1', 'dev-alice', 'key-ring');
    const pt = enc.encode('secret key ring bytes');

    const sealed = seal(alice.publicKey, pt, aad, makeRandom(5));
    expect(sealed.length).toBe(32 + 24 + pt.length + 16);
    expect(open(alice.x25519Priv, sealed, aad)).toEqual(pt);
    expect(open(bob.x25519Priv, sealed, aad)).toBeNull();
    expect(open(alice.x25519Priv, seal(alice.publicKey, new Uint8Array(0), aad), aad)).toEqual(new Uint8Array(0));

    expect(open(alice.x25519Priv, sealed, sealAad('vault-2', 'dev-alice', 'key-ring'))).toBeNull();
    expect(open(alice.x25519Priv, sealed, sealAad('vault-1', 'dev-bob', 'key-ring'))).toBeNull();
    expect(open(alice.x25519Priv, sealed, sealAad('vault-1', 'dev-alice', 'grant'))).toBeNull();

    for (const offset of [0, 32, 56, sealed.length - 1]) {
      const tampered = sealed.slice();
      tampered[offset] ^= 0x01;
      expect(open(alice.x25519Priv, tampered, aad)).toBeNull();
    }
    expect(open(alice.x25519Priv, sealed.subarray(0, 71), aad)).toBeNull();
    const zeroEph = sealed.slice();
    zeroEph.fill(0, 0, 32);
    expect(open(alice.x25519Priv, zeroEph, aad)).toBeNull();
  });

  it('exports SecureStore constants and round-trips KeyRing & BucketCredential safely', () => {
    expect(SECURE_KEY_DEVICE).toBe('device-key');
    expect(SECURE_KEY_BUCKET_CREDENTIAL).toBe('bucket-credential');
    expect(SECURE_KEY_RING).toBe('key-ring');

    const store = makeSecureStore();
    expect(loadKeyRing(store)).toBeNull();
    expect(loadBucketCredential(store)).toBeNull();

    const ring: KeyRing = {
      vaultId: 'vault-abc',
      secrets: [{ epoch: 1, secret: new Uint8Array(32).fill(1) }, { epoch: 2, secret: new Uint8Array(32).fill(2) }],
    };
    cacheKeyRing(store, ring);
    expect(loadKeyRing(store)).toEqual(ring);
    store.set(SECURE_KEY_RING, '!!!not-base64!!!');
    expect(loadKeyRing(store)).toBeNull();
    store.set(SECURE_KEY_RING, btoa('\x80')); // empty msgpack object (missing vaultId/secrets)
    expect(loadKeyRing(store)).toBeNull();

    const cred = { accessKeyId: 'AKIA-123', secretAccessKey: 'SECRET-456' };
    saveBucketCredential(store, cred);
    expect(JSON.parse(store.map.get(SECURE_KEY_BUCKET_CREDENTIAL) ?? '')).toEqual(cred);
    expect(loadBucketCredential(store)).toEqual(cred);
    store.set(SECURE_KEY_BUCKET_CREDENTIAL, '{bad-json');
    expect(loadBucketCredential(store)).toBeNull();
    store.set(SECURE_KEY_BUCKET_CREDENTIAL, JSON.stringify({ accessKeyId: '', secretAccessKey: 'x' }));
    expect(loadBucketCredential(store)).toBeNull();
  });

  it('derives stable §6 dataKey and round-trips sealPayload/openPayload with rawHeaderBytes AAD', () => {
    const s1 = new Uint8Array(32).fill(0x41);
    const s2 = new Uint8Array(32).fill(0x42);
    const ring: KeyRing = { vaultId: 'v-123', secrets: [{ epoch: 1, secret: s1 }] };

    const k1 = dataKey('v-123', 1, s1);
    expect(k1).toEqual(hkdf(sha256, s1, enc.encode('v-123'), new Uint8Array([...enc.encode('op2p-data'), 0, 0, 0, 1]), 32));
    expect(dataKey('v-123', 1, s1)).toEqual(k1);
    expect(dataKey('v-123', 2, s1)).not.toEqual(k1);
    expect(dataKey('v-999', 1, s1)).not.toEqual(k1);
    expect(dataKey('v-123', 1, s2)).not.toEqual(k1);
    expect(() => dataKey('v-123', 0, s1)).toThrow(RangeError);
    expect(() => dataKey('v-123', 1, new Uint8Array(16))).toThrow(RangeError);

    const rawHeader = new Uint8Array([0x81, 0xa4, 0x6b, 0x69, 0x6e, 0x64]);
    const pt = enc.encode('hello encrypted batch');
    const ct = sealPayload(k1, pt, rawHeader, makeRandom(9));
    expect(openPayload(ring, 1, ct, rawHeader)).toEqual({ ok: true, plaintext: pt });
    expect(openPayload(ring, 2, ct, rawHeader)).toEqual({ ok: false, reason: 'no-key' });

    const alteredHeader = rawHeader.slice();
    alteredHeader[0] ^= 0xff;
    expect(openPayload(ring, 1, ct, alteredHeader)).toEqual({ ok: false, reason: 'bad-auth' });
    const tampered = ct.slice();
    tampered[tampered.length - 1] ^= 0x01;
    expect(openPayload(ring, 1, tampered, rawHeader)).toEqual({ ok: false, reason: 'bad-auth' });
    expect(openPayload(ring, 1, ct.subarray(0, 39), rawHeader)).toEqual({ ok: false, reason: 'bad-auth' });
  });

  it('round-trips sealBlob/openBlob and reports no-key, bad-auth, hash-mismatch, and malformed', () => {
    const s1 = new Uint8Array(32).fill(0x51);
    const s2 = new Uint8Array(32).fill(0x52);
    const ring: KeyRing = { vaultId: 'v-123', secrets: [{ epoch: 1, secret: s1 }] };
    const pt = enc.encode('attachment-binary-payload');
    const expectedHex = sha256Hex(pt);
    const keyName = `v-123/blobs/${expectedHex}`;

    const wire = sealBlob(dataKey('v-123', 1, s1), 1, pt, keyName, makeRandom(13));
    const backing = new Uint8Array(wire.length + 10);
    backing.set(wire, 5);
    expect(openBlob(ring, backing.subarray(5, 5 + wire.length), keyName, expectedHex)).toEqual({ ok: true, plaintext: pt });

    const wireEp2 = sealBlob(dataKey('v-123', 2, s2), 2, pt, keyName, makeRandom(14));
    expect(openBlob(ring, wireEp2, keyName, expectedHex)).toEqual({ ok: false, reason: 'no-key' });

    const tampered = wire.slice();
    tampered[tampered.length - 1] ^= 0x01;
    expect(openBlob(ring, tampered, keyName, expectedHex)).toEqual({ ok: false, reason: 'bad-auth' });
    expect(openBlob(ring, wire, 'v-123/blobs/other', expectedHex)).toEqual({ ok: false, reason: 'bad-auth' });
    expect(openBlob(ring, wire, keyName, '0'.repeat(64))).toEqual({ ok: false, reason: 'hash-mismatch' });
    expect(openBlob(ring, wire.subarray(0, 43), keyName, expectedHex)).toEqual({ ok: false, reason: 'malformed' });
    const zeroEp = wire.slice();
    zeroEp.fill(0, 0, 4);
    expect(openBlob(ring, zeroEp, keyName, expectedHex)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('bridgePeer derives deterministic §4 bigint and enforces 1 <= k <= 4096', () => {
    const { publicKey } = makeEdKeyPair(33);
    const { publicKey: otherPub } = makeEdKeyPair(44);
    const p1 = bridgePeer(publicKey, MIN_BRIDGE_K);
    expect(typeof p1).toBe('bigint');
    expect(p1).toBe(bridgePeer(publicKey, 1));
    expect(p1).not.toBe(bridgePeer(publicKey, 2));
    expect(p1).not.toBe(bridgePeer(publicKey, MAX_BRIDGE_K));
    expect(p1).not.toBe(bridgePeer(otherPub, 1));
    expect(p1).not.toBe(deriveMainPeer(publicKey));

    const ref = sha256(new Uint8Array([...enc.encode('bridge'), 0, ...publicKey, 0, 0, 0, 0, 1]));
    expect(p1).toBe(new DataView(ref.buffer).getBigUint64(0, false));
    for (const badK of [0, -1, 4097, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => bridgePeer(publicKey, badK)).toThrow(RangeError);
    }
  });

  it('createRecoveryKey/parseRecoveryCode round-trips and rejects bad checksum or nonzero pad bits', () => {
    const rec = createRecoveryKey(makeRandom(77));
    expect(rec.seed.length).toBe(32);
    expect(rec.publicKey).toEqual(ed25519.getPublicKey(rec.seed));
    expect(rec.code).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){13}$/);
    expect(parseRecoveryCode(rec.code)).toEqual({ seed: rec.seed, publicKey: rec.publicKey });
    const normCode = `  ${rec.code.toLowerCase().replace(/-/g, ' ')}  `;
    expect(parseRecoveryCode(normCode)).toEqual({ seed: rec.seed, publicKey: rec.publicKey });

    const aad = sealAad('vault-1', 'recovery', 'key-ring');
    const sealed = seal(rec.publicKey, enc.encode('ring'), aad, makeRandom(88));
    expect(open(ed25519.utils.toMontgomerySecret(rec.seed), sealed, aad)).toEqual(enc.encode('ring'));

    const parts = rec.code.split('-');
    parts[13] = (parts[13][0] === 'A' ? 'B' : 'A') + parts[13].slice(1);
    expect(parseRecoveryCode(parts.join('-'))).toBeNull();

    // Nonzero trailing 4 pad bits in char 52 (same 256-bit seed & valid checksum) MUST be rejected
    const raw = rec.code.replace(/-/g, '').split('');
    raw[51] = raw[51] === 'A' ? 'B' : 'R';
    expect(parseRecoveryCode(raw.join(''))).toBeNull();

    expect(parseRecoveryCode(rec.code.slice(0, -4))).toBeNull();
    expect(parseRecoveryCode('0'.repeat(56))).toBeNull();
    const defRec = createRecoveryKey();
    expect(parseRecoveryCode(defRec.code)).toEqual({ seed: defRec.seed, publicKey: defRec.publicKey });
  });
});
