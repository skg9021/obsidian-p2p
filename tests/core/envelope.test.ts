import { ed25519 } from '@noble/curves/ed25519';
import {
  ENVELOPE_VERSION,
  EnvelopeHeader,
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  base32Encode,
  blobKey,
  decodeEnvelope,
  deriveDeviceId,
  encodeEnvelope,
  manifestKey,
  mirrorKey,
  pad12,
  parseSeq,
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
    encrypted: false,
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
  });

  it('rejects malformed header fields during verifyEnvelope', () => {
    const { publicKey, deviceId, sign } = makeKeypair(41);
    const payload = new Uint8Array([1, 2, 3, 4, 5]);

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

    const encryptedWire = encodeEnvelope(
      makeHeader({
        deviceId,
        publicKey,
        encrypted: true as unknown as false,
      }),
      payload,
      sign,
    );
    expect(verifyEnvelope(decodeEnvelope(encryptedWire))).toEqual({
      invalid: 'encrypted envelopes are not supported in R1',
    });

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

    const emptyVaultWire = encodeEnvelope(
      makeHeader({ deviceId, publicKey, vaultId: '' }),
      payload,
      sign,
    );
    expect(verifyEnvelope(decodeEnvelope(emptyVaultWire))).toEqual({
      invalid: 'missing vaultId',
    });

    const oobPartWire = encodeEnvelope(
      makeHeader({
        deviceId,
        publicKey,
        parts: [{ docId: VAULT_DOC_ID, offset: 0, length: payload.length + 1 }],
      }),
      payload,
      sign,
    );
    expect(verifyEnvelope(decodeEnvelope(oobPartWire))).toEqual({
      invalid: 'invalid batch part bounds',
    });

    const negPartWire = encodeEnvelope(
      makeHeader({
        deviceId,
        publicKey,
        parts: [{ docId: VAULT_DOC_ID, offset: -1, length: 2 }],
      }),
      payload,
      sign,
    );
    expect(verifyEnvelope(decodeEnvelope(negPartWire))).toEqual({
      invalid: 'invalid batch part bounds',
    });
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
  });
});
