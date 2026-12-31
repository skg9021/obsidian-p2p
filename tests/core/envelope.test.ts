import { ed25519, x25519 } from '@noble/curves/ed25519';
import { Random, SecureStore } from '../../src/core/ports';
import { deriveMainPeer, formatFingerprint, loadOrCreate } from '../../src/core/sync/device-identity';
import {
  ENVELOPE_VERSION,
  EnvelopeEncryption,
  EnvelopeHeader,
  EnvelopeKind,
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  base32Encode,
  blobKey,
  decodeEnvelope,
  deriveDeviceId,
  encodeEnvelope,
  gcLogKey,
  grantKey,
  inviteKey,
  joinRequestKey,
  manifestKey,
  memberLogKey,
  mirrorKey,
  pad12,
  pad13,
  parseSeq,
  secretKeyRingKey,
  snapshotKey,
  updateKey,
  vaultJsonKey,
  verifyEnvelope,
} from '../../src/core/sync/envelope';

function makeKeypair(seedByte: number): {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
  deviceId: string;
  sign: (bytes: Uint8Array) => Uint8Array;
} {
  const privateKey = new Uint8Array(32).fill(seedByte);
  const publicKey = ed25519.getPublicKey(privateKey);
  const deviceId = deriveDeviceId(publicKey);
  const sign = (bytes: Uint8Array) => ed25519.sign(bytes, privateKey);
  return { privateKey, publicKey, deviceId, sign };
}

function makeHeader(
  overrides: Partial<EnvelopeHeader> & {
    deviceId: string;
    publicKey: Uint8Array;
  },
): EnvelopeHeader {
  return {
    kind: 'batch',
    formatVersion: FORMAT_VERSION,
    minReaderVersion: MIN_READER_VERSION,
    pluginVersion: '0.2.0',
    loroVersion: '1.21.1',
    encryption: 'data-key',
    epoch: 1,
    vaultId: 'vault1234567890ab',
    seq: 1,
    createdAt: 1700000000000,
    parts: [{ docId: VAULT_DOC_ID, offset: 0, length: 5 }],
    ...overrides,
  };
}

describe('envelope', () => {
  it('encodes RFC 4648 lowercase unpadded Base32 test vectors', () => {
    const enc = (s: string) => base32Encode(new TextEncoder().encode(s));
    expect(enc('')).toBe('');
    expect(enc('f')).toBe('my');
    expect(enc('fo')).toBe('mzxq');
    expect(enc('foo')).toBe('mzxw6');
    expect(enc('foob')).toBe('mzxw6yq');
    expect(enc('fooba')).toBe('mzxw6ytb');
    expect(enc('foobar')).toBe('mzxw6ytboi');
  });

  it('round-trips encode, decode, and verify for batch, snapshot, and manifest envelopes', () => {
    const { publicKey, deviceId, sign } = makeKeypair(7);
    expect(deviceId).toMatch(/^[a-z2-7]{16}$/);

    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    for (const kind of ['batch', 'snapshot', 'manifest'] as const) {
      const header = makeHeader({
        kind,
        deviceId,
        publicKey,
        parts: kind === 'batch' ? [{ docId: VAULT_DOC_ID, offset: 0, length: 5 }] : undefined,
      });

      const wire = encodeEnvelope(header, payload, sign);
      const decoded = decodeEnvelope(wire);

      expect(decoded.envelopeVersion).toBe(ENVELOPE_VERSION);
      expect(decoded.header.kind).toBe(kind);
      expect(decoded.header.vaultId).toBe(header.vaultId);
      expect(decoded.header.deviceId).toBe(deviceId);
      expect(decoded.header.publicKey).toEqual(publicKey);
      expect(decoded.payload).toEqual(payload);
      if (kind !== 'batch') {
        expect(decoded.header.parts).toBeUndefined();
      }
      expect(verifyEnvelope(decoded)).toBe('ok');
    }
  });

  it('round-trips all R2 kinds, encryption modes, optional fields, and wire headerBytes callback', () => {
    const { publicKey, deviceId, sign } = makeKeypair(9);
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const r2Cases: Array<[EnvelopeKind, EnvelopeEncryption, number | undefined]> = [
      ['member', 'data-key', 1],
      ['invite', 'data-key', 2],
      ['gc-log', 'data-key', 3],
      ['grant', 'sealed', undefined],
      ['sealed-key', 'sealed', undefined],
      ['join-request', 'none', undefined],
    ];
    for (const [kind, encryption, epoch] of r2Cases) {
      const header = makeHeader({ kind, encryption, epoch, deviceId, publicKey, parts: undefined });
      const decoded = decodeEnvelope(encodeEnvelope(header, payload, sign));
      expect(decoded.header.encryption).toBe(encryption);
      expect(decoded.header.epoch).toBe(epoch);
      expect(verifyEnvelope(decoded, { expectedKind: kind, expectedVaultId: header.vaultId, expectedDeviceId: deviceId })).toBe('ok');
    }

    let capturedHeaderBytes: Uint8Array | undefined;
    const wire = encodeEnvelope(
      makeHeader({ deviceId, publicKey, memberHeads: ['h1'], bridgeKs: [1, 7], adopts: { dev2: 42 } }),
      (rawHeaderBytes) => {
        capturedHeaderBytes = rawHeaderBytes.slice();
        rawHeaderBytes[0] ^= 0xff;
        return new Uint8Array([99, 100, 101]);
      },
      sign,
    );
    const decoded = decodeEnvelope(wire);
    expect(verifyEnvelope(decoded)).toBe('ok');
    expect(decoded.headerBytes).toEqual(capturedHeaderBytes);
    expect(decoded.header.memberHeads).toEqual(['h1']);
    expect(decoded.header.bridgeKs).toEqual([1, 7]);
    expect(decoded.header.adopts).toEqual({ dev2: 42 });
    expect(decoded.payload).toEqual(new Uint8Array([99, 100, 101]));
  });

  it('round-trips an empty payload cleanly', () => {
    const { publicKey, deviceId, sign } = makeKeypair(11);
    const header = makeHeader({ deviceId, publicKey, parts: [] });
    const wire = encodeEnvelope(header, new Uint8Array(0), sign);
    const decoded = decodeEnvelope(wire);

    expect(decoded.payload).toEqual(new Uint8Array(0));
    expect(verifyEnvelope(decoded)).toBe('ok');
  });

  it('fails verification when payload is tampered', () => {
    const { publicKey, deviceId, sign } = makeKeypair(13);
    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    const header = makeHeader({ deviceId, publicKey });
    const wire = encodeEnvelope(header, payload, sign);

    // Flip a bit in the payload (just before the 68-byte signature trailer)
    const tampered = wire.slice();
    tampered[tampered.length - 68 - 1] ^= 0x01;

    const decoded = decodeEnvelope(tampered);
    expect(verifyEnvelope(decoded)).toEqual({
      invalid: 'invalid Ed25519 signature',
    });
  });

  it('fails verification when signature is tampered', () => {
    const { publicKey, deviceId, sign } = makeKeypair(17);
    const wire = encodeEnvelope(
      makeHeader({ deviceId, publicKey }),
      new Uint8Array([1, 2, 3, 4, 5]),
      sign,
    );

    const tampered = wire.slice();
    tampered[tampered.length - 1] ^= 0xff;

    const decoded = decodeEnvelope(tampered);
    expect(verifyEnvelope(decoded)).toEqual({
      invalid: 'invalid Ed25519 signature',
    });
  });

  it('fails verification when deviceId does not match publicKey', () => {
    const devA = makeKeypair(19);
    const devB = makeKeypair(23);

    // Claim devA's deviceId but sign with devB's keypair
    const header = makeHeader({
      deviceId: devA.deviceId,
      publicKey: devB.publicKey,
    });
    const wire = encodeEnvelope(header, new Uint8Array([1, 2, 3, 4, 5]), devB.sign);
    const decoded = decodeEnvelope(wire);

    expect(verifyEnvelope(decoded)).toEqual({
      invalid: 'deviceId does not match publicKey',
    });
  });

  it('returns unsupported when minReaderVersion exceeds FORMAT_VERSION', () => {
    const { publicKey, deviceId, sign } = makeKeypair(29);
    const header = makeHeader({
      deviceId,
      publicKey,
      formatVersion: FORMAT_VERSION + 1,
      minReaderVersion: FORMAT_VERSION + 1,
    });

    const wire = encodeEnvelope(header, new Uint8Array([9, 8, 7]), sign);
    const decoded = decodeEnvelope(wire);
    expect(verifyEnvelope(decoded)).toBe('unsupported');
  });

  it('rejects malformed wire bytes during decodeEnvelope', () => {
    expect(() => decodeEnvelope(new Uint8Array(10))).toThrow(/too short/i);

    const { publicKey, deviceId, sign } = makeKeypair(31);
    const wire = encodeEnvelope(
      makeHeader({ deviceId, publicKey }),
      new Uint8Array([1, 2, 3, 4, 5]),
      sign,
    );

    const badMagic = wire.slice();
    badMagic[0] = 0x00;
    expect(() => decodeEnvelope(badMagic)).toThrow(/magic/i);

    const badVersion = wire.slice();
    badVersion[4] = 99;
    expect(() => decodeEnvelope(badVersion)).toThrow(/envelopeVersion/i);

    const badSigLen = wire.slice();
    badSigLen[badSigLen.length - 65] = 32;
    expect(() => decodeEnvelope(badSigLen)).toThrow(/signature length/i);

    // Max u32 headerLen (0xffffffff) must fail bounds check without integer overflow
    const hugeHeaderLen = wire.slice();
    hugeHeaderLen[5] = 0xff;
    hugeHeaderLen[6] = 0xff;
    hugeHeaderLen[7] = 0xff;
    hugeHeaderLen[8] = 0xff;
    expect(() => decodeEnvelope(hugeHeaderLen)).toThrow(/exceeds available bytes/i);
  });

  it('decodes and verifies an envelope stored in a subarray with non-zero byteOffset', () => {
    const { publicKey, deviceId, sign } = makeKeypair(37);
    const payload = new Uint8Array([42, 43, 44]);
    const wire = encodeEnvelope(
      makeHeader({
        deviceId,
        publicKey,
        parts: [{ docId: VAULT_DOC_ID, offset: 0, length: payload.length }],
      }),
      payload,
      sign,
    );

    const backing = new Uint8Array(wire.length + 16);
    backing.fill(0xaa);
    backing.set(wire, 7);
    const slice = backing.subarray(7, 7 + wire.length);

    const decoded = decodeEnvelope(slice);
    expect(verifyEnvelope(decoded)).toBe('ok');
    expect(decoded.payload).toEqual(payload);
    expect(decoded.headerBytes).toEqual(decodeEnvelope(wire).headerBytes);
  });

  it('rejects malformed header fields during verifyEnvelope', () => {
    const { publicKey, deviceId, sign } = makeKeypair(41);
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const verifyWith = (overrides: Partial<EnvelopeHeader>) =>
      verifyEnvelope(decodeEnvelope(encodeEnvelope(makeHeader({ deviceId, publicKey, ...overrides }), payload, sign)));

    for (const badVersion of [NaN, 0, -1, 1.5]) {
      const wire = encodeEnvelope(
        makeHeader({ deviceId, publicKey, minReaderVersion: badVersion }),
        payload,
        sign,
      );
      expect(verifyEnvelope(decodeEnvelope(wire))).toEqual({
        invalid: 'invalid minReaderVersion',
      });
    }

    expect(verifyWith({ encryption: 'bogus' as unknown as EnvelopeEncryption })).toEqual({
      invalid: 'invalid envelope encryption mode',
    });
    for (const [kind, encryption, epoch] of [
      ['batch', 'none', undefined],
      ['batch', 'sealed', undefined],
      ['member', 'none', undefined],
      ['grant', 'data-key', 1],
      ['grant', 'none', undefined],
      ['sealed-key', 'data-key', 1],
      ['join-request', 'data-key', 1],
      ['join-request', 'sealed', undefined],
    ] as Array<[EnvelopeKind, EnvelopeEncryption, number | undefined]>) {
      expect(verifyWith({ kind, encryption, epoch })).toEqual({
        invalid: `encryption '${encryption}' is not allowed for kind '${kind}'`,
      });
    }
    for (const badEpoch of [undefined, 0, -1, 1.5, 0x1_0000_0000]) {
      expect(verifyWith({ kind: 'batch', encryption: 'data-key', epoch: badEpoch })).toEqual({
        invalid: 'invalid or missing epoch for data-key envelope',
      });
    }
    for (const [kind, encryption] of [
      ['grant', 'sealed'],
      ['join-request', 'none'],
    ] as Array<[EnvelopeKind, EnvelopeEncryption]>) {
      expect(verifyWith({ kind, encryption, epoch: 1 })).toEqual({
        invalid: `epoch must be omitted for ${encryption} envelope`,
      });
    }

    const badKindWire = encodeEnvelope(
      makeHeader({
        deviceId,
        publicKey,
        kind: 'unknown' as unknown as EnvelopeHeader['kind'],
      }),
      payload,
      sign,
    );
    expect(verifyEnvelope(decodeEnvelope(badKindWire))).toEqual({
      invalid: 'invalid envelope kind',
    });
    expect(verifyWith({ kind: 'toString' as unknown as EnvelopeKind })).toEqual({
      invalid: 'invalid envelope kind',
    });

    const emptyVaultWire = encodeEnvelope(
      makeHeader({ deviceId, publicKey, vaultId: '' }),
      payload,
      sign,
    );
    expect(verifyEnvelope(decodeEnvelope(emptyVaultWire))).toEqual({
      invalid: 'missing vaultId',
    });

    // verifyEnvelope enforces expectations and defers header.parts bounds to BatchVerifier
    const validDecoded = decodeEnvelope(
      encodeEnvelope(
        makeHeader({ deviceId, publicKey, parts: [{ docId: VAULT_DOC_ID, offset: 0, length: payload.length + 10 }] }),
        payload,
        sign,
      ),
    );
    expect(verifyEnvelope(validDecoded)).toBe('ok');
    expect(verifyEnvelope(validDecoded, { expectedKind: 'member' })).toEqual({ invalid: 'expected member envelope, got batch' });
    expect(verifyEnvelope(validDecoded, { expectedVaultId: 'other-vault' })).toEqual({ invalid: 'vaultId does not match expected vault' });
    expect(verifyEnvelope(validDecoded, { expectedDeviceId: 'otherdevice12345' })).toEqual({ invalid: 'deviceId does not match key prefix' });
  });
});

describe('bucket key builders and parsers', () => {
  it('pads and parses 12-digit sequence numbers', () => {
    expect(pad12(0)).toBe('000000000000');
    expect(pad12(42)).toBe('000000000042');
    expect(pad12(999_999_999_999)).toBe('999999999999');

    expect(() => pad12(-1)).toThrow(RangeError);
    expect(() => pad12(1.5)).toThrow(RangeError);
    expect(() => pad12(1_000_000_000_000)).toThrow(RangeError);

    expect(parseSeq('v1/updates/dev1/000000000042')).toBe(42);
    expect(parseSeq('000000000000')).toBe(0);
    expect(() => parseSeq('v1/updates/dev1/42')).toThrow();
    expect(() => parseSeq('v1/updates/dev1/notanumber12')).toThrow();
  });

  it('builds canonical bucket keys', () => {
    expect(updateKey('v1', 'dev1', 7)).toBe('v1/updates/dev1/000000000007');
    expect(snapshotKey('v1', 'doc1', 'abcd')).toBe('v1/snapshots/docs/doc1/abcd');
    expect(manifestKey('v1', 'dev1', 3)).toBe('v1/snapshots/manifest/dev1/000000000003');
    expect(blobKey('v1', 'deadbeef')).toBe('v1/blobs/deadbeef');
    expect(mirrorKey('v1', 'Notes/Daily.md')).toBe('v1/mirror/Notes/Daily.md');
    expect(mirrorKey('v1', '/Notes/Daily.md')).toBe('v1/mirror/Notes/Daily.md');
    expect(vaultJsonKey('v1')).toBe('v1/vault.json');

    expect(memberLogKey('v1', 0, 'abcdefghijklmnop')).toBe('v1/members/log/000000000000-abcdefghijklmnop');
    expect(inviteKey('v1', 'inv123')).toBe('v1/join-requests/inv123/invite');
    expect(joinRequestKey('v1', 'inv123')).toBe('v1/join-requests/inv123/request');
    expect(grantKey('v1', 'inv123', 'owner1')).toBe('v1/join-requests/inv123/grant/owner1');
    expect(secretKeyRingKey('v1', 2, 'dev1')).toBe('v1/keys/secret/000000000002/dev1');
    expect(secretKeyRingKey('v1', 1, 'recovery')).toBe('v1/keys/secret/000000000001/recovery');
    expect(() => secretKeyRingKey('v1', 0, 'dev1')).toThrow(RangeError);
    expect(gcLogKey('v1', 42, 'owner1')).toBe('v1/gc-log/0000000000042-owner1');
    expect(gcLogKey('v1', 1_700_000_000_000, 'owner1')).toBe('v1/gc-log/1700000000000-owner1');
    expect(() => pad13(-1)).toThrow(RangeError);
    expect(() => pad13(10_000_000_000_000)).toThrow(RangeError);
  });
});

describe('device-identity', () => {
  it('stores under device-key, derives matching X25519 private key, and formats fingerprint', () => {
    const map = new Map<string, string>();
    const store: SecureStore = {
      get: (k) => map.get(k) ?? null,
      set: (k, v) => { map.set(k, v); },
      delete: (k) => { map.delete(k); },
    };
    const random: Random = { bytes: (n) => new Uint8Array(n).fill(21) };

    const id1 = loadOrCreate(store, random);
    expect(map.has('device-key')).toBe(true);
    expect(map.size).toBe(1);

    const id2 = loadOrCreate(store);
    expect(id2.deviceId).toBe(id1.deviceId);
    expect(id2.publicKey).toEqual(id1.publicKey);
    expect(id2.mainPeer).toBe(deriveMainPeer(id1.publicKey));

    const xPriv = id1.x25519PrivateKey();
    expect(xPriv).toHaveLength(32);
    expect(x25519.getPublicKey(xPriv)).toEqual(ed25519.utils.toMontgomery(id1.publicKey));
    xPriv[0] ^= 0xff;
    expect(x25519.getPublicKey(id1.x25519PrivateKey())).toEqual(ed25519.utils.toMontgomery(id1.publicKey));

    const fp = id1.fingerprint();
    expect(fp).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(fp).toBe(formatFingerprint(id1.deviceId));
    expect(fp.replace(/-/g, '')).toBe(id1.deviceId.slice(0, 12).toUpperCase());
  });
});
