import { ed25519 } from '@noble/curves/ed25519';
import { Clock, Logger } from '../../src/core/ports';
import { BackupStatusObservable } from '../../src/core/sync/diagnostics';
import {
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  decodeEnvelope,
  deriveDeviceId,
  encodeEnvelope,
} from '../../src/core/sync/envelope';
import {
  BatchVerifier,
  READ_ONLY_UPDATE_NOTICE,
  VerifierNotice,
  verifyBatch,
} from '../../src/core/sync/verifier';

function makeFakeClock(initialMs = 1_000_000): Clock & { advance(ms: number): void } {
  let now = initialMs;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  };
}

function makeLogger(): Logger & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    debug: () => undefined,
    info: () => undefined,
    warn: (msg) => warnings.push(msg),
    error: () => undefined,
  };
}

function buildSignedBatch(opts: {
  privateKey?: Uint8Array;
  vaultId?: string;
  deviceIdOverride?: string;
  minReaderVersion?: number;
  kind?: 'batch' | 'snapshot' | 'manifest';
  payload?: Uint8Array;
} = {}) {
  const priv = opts.privateKey ?? new Uint8Array(32).fill(7);
  const pub = ed25519.getPublicKey(priv);
  const deviceId = opts.deviceIdOverride ?? deriveDeviceId(pub);
  const payload = opts.payload ?? new TextEncoder().encode('batch-payload');

  const wire = encodeEnvelope(
    {
      kind: opts.kind ?? 'batch',
      formatVersion: opts.minReaderVersion ?? FORMAT_VERSION,
      minReaderVersion: opts.minReaderVersion ?? MIN_READER_VERSION,
      pluginVersion: '0.2.0',
      loroVersion: '1.21.1',
      encryption: 'data-key',
      epoch: 1,
      vaultId: opts.vaultId ?? 'vault1',
      deviceId,
      publicKey: pub,
      seq: 1,
      createdAt: 123456,
      parts: [{ docId: VAULT_DOC_ID, offset: 0, length: payload.length }],
    },
    payload,
    (bytes) => ed25519.sign(bytes, priv),
  );

  return { wire, deviceId, pub, priv };
}

describe('verifyBatch & BatchVerifier', () => {
  it('accepts a valid signed batch envelope', () => {
    const { wire, deviceId } = buildSignedBatch({ vaultId: 'v1' });
    const decoded = decodeEnvelope(wire);
    expect(
      verifyBatch(decoded, { expectedVaultId: 'v1', expectedDeviceId: deviceId }),
    ).toBe('ok');
  });

  it('returns invalid for a tampered payload', () => {
    const { wire, deviceId } = buildSignedBatch();
    const tampered = wire.slice();
    // Flip a byte inside the payload (before the 68-byte signature trailer)
    tampered[tampered.length - 68 - 2] ^= 0xff;
    const decoded = decodeEnvelope(tampered);

    const res = verifyBatch(decoded, { expectedDeviceId: deviceId });
    expect(res).toEqual({ invalid: expect.stringMatching(/signature/i) });
  });

  it('returns invalid when deviceId does not match publicKey hash', () => {
    const { wire } = buildSignedBatch({ deviceIdOverride: 'aaaaaaaaaaaaaaaa' });
    const decoded = decodeEnvelope(wire);

    const res = verifyBatch(decoded);
    expect(res).toEqual({ invalid: expect.stringMatching(/deviceId/i) });
  });

  it('returns invalid when envelope deviceId does not match key prefix', () => {
    const { wire } = buildSignedBatch();
    const decoded = decodeEnvelope(wire);

    const res = verifyBatch(decoded, { expectedDeviceId: 'otherdevice12345' });
    expect(res).toEqual({ invalid: expect.stringMatching(/prefix/i) });
  });

  it('returns unsupported for minReaderVersion > FORMAT_VERSION and enters read-only mode', () => {
    const clock = makeFakeClock();
    const logger = makeLogger();
    const status = new BackupStatusObservable();
    const notices: VerifierNotice[] = [];

    const verifier = new BatchVerifier({
      logger,
      clock,
      status,
      onNotice: (n) => notices.push(n),
    });

    const { wire, deviceId } = buildSignedBatch({
      minReaderVersion: FORMAT_VERSION + 1,
    });
    const decoded = decodeEnvelope(wire);

    const res = verifier.verify(decoded, `vault1/updates/${deviceId}/000000000001`, {
      expectedVaultId: 'vault1',
      expectedDeviceId: deviceId,
    });

    expect(res).toBe('unsupported');
    expect(verifier.isReadOnly()).toBe(true);
    expect(verifier.getReadOnlyReason()).toBe(READ_ONLY_UPDATE_NOTICE);
    expect(status.get().readOnlyReason).toBe(READ_ONLY_UPDATE_NOTICE);
    expect(notices).toEqual([{ kind: 'read-only', message: READ_ONLY_UPDATE_NOTICE }]);
  });

  it('rate-limits invalid batch notices to 1 per minute per kind', () => {
    const clock = makeFakeClock(10_000);
    const logger = makeLogger();
    const notices: VerifierNotice[] = [];

    const verifier = new BatchVerifier({
      logger,
      clock,
      onNotice: (n) => notices.push(n),
    });

    const { wire } = buildSignedBatch();
    const tampered = wire.slice();
    tampered[tampered.length - 68 - 1] ^= 0x01;
    const decoded = decodeEnvelope(tampered);

    verifier.verify(decoded, 'k1');
    clock.advance(30_000);
    verifier.verify(decoded, 'k2');
    expect(notices).toHaveLength(1);

    clock.advance(30_001);
    verifier.verify(decoded, 'k3');
    expect(notices).toHaveLength(2);
    expect(logger.warnings).toHaveLength(3);
  });
});
