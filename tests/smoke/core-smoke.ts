import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519';
import {
  FORMAT_VERSION,
  InMemoryObjectStore,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  decodeEnvelope,
  deriveDeviceId,
  encodeEnvelope,
  updateKey,
  verifyEnvelope,
} from '../../src/core/index';

async function main(): Promise<void> {
  const store = new InMemoryObjectStore();

  const privateKey = new Uint8Array(32).fill(42);
  const publicKey = ed25519.getPublicKey(privateKey);
  const deviceId = deriveDeviceId(publicKey);
  const sign = (bytes: Uint8Array) => ed25519.sign(bytes, privateKey);

  const vaultId = 'smokevault123456';
  const payload = new TextEncoder().encode('hello from plain node core smoke test');
  const header = {
    kind: 'batch' as const,
    formatVersion: FORMAT_VERSION,
    minReaderVersion: MIN_READER_VERSION,
    pluginVersion: '0.2.0',
    loroVersion: '1.21.1',
    encrypted: false as const,
    vaultId,
    deviceId,
    publicKey,
    seq: 1,
    createdAt: Date.now(),
    parts: [{ docId: VAULT_DOC_ID, offset: 0, length: payload.length }],
  };

  const wire = encodeEnvelope(header, payload, sign);
  const key = updateKey(vaultId, deviceId, 1);

  assert.equal(await store.put(key, wire, { ifNoneMatch: true }), 'created');
  assert.equal(await store.put(key, wire, { ifNoneMatch: true }), 'exists');

  const fetched = await store.get(key);
  assert.ok(fetched !== null, 'expected stored envelope to be readable');

  const decoded = decodeEnvelope(fetched);
  assert.equal(verifyEnvelope(decoded), 'ok');
  assert.deepEqual(decoded.payload, payload);

  // Tampered payload must fail verification
  const tampered = fetched.slice();
  tampered[tampered.length - 68 - 1] ^= 0x01;
  const tamperedResult = verifyEnvelope(decodeEnvelope(tampered));
  assert.notEqual(tamperedResult, 'ok', 'expected tampered payload to fail verification');

  // Higher minReaderVersion must return 'unsupported'
  const futureWire = encodeEnvelope(
    { ...header, formatVersion: FORMAT_VERSION + 1, minReaderVersion: FORMAT_VERSION + 1 },
    payload,
    sign,
  );
  assert.equal(verifyEnvelope(decodeEnvelope(futureWire)), 'unsupported');

  console.log('core-smoke: PASS (encoded, stored, decoded, and verified signed envelope in plain Node)');
}

main().catch((err) => {
  console.error('core-smoke: FAIL', err);
  process.exit(1);
});
