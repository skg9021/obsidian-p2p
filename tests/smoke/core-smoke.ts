import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519';
import {
  Clock,
  EditorPort,
  FORMAT_VERSION,
  InMemoryLocalStore,
  InMemoryObjectStore,
  Logger,
  MIN_READER_VERSION,
  MemoryDisk,
  PlatformEnv,
  Random,
  SecureStore,
  VAULT_DOC_ID,
  createSyncCore,
  decodeEnvelope,
  deriveDeviceId,
  encodeEnvelope,
  saveBucketCredential,
  updateKey,
  verifyEnvelope,
} from '../../src/core/index';

function makeSecureStore(): SecureStore {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    delete: (k) => {
      map.delete(k);
    },
  };
}

function makeRandom(seed: number): Random {
  let state = seed >>> 0;
  return {
    bytes(n: number): Uint8Array {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[i] = (state >>> 24) & 0xff;
      }
      return out;
    },
  };
}

function makeNoopLogger(): Logger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function makeClock(): Clock {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

function makeEditor(): EditorPort {
  return {
    ignoreNext: () => undefined,
    isEditorOpen: () => true,
  };
}

function makePlatform(): PlatformEnv {
  return {
    isOnline: () => true,
    isWifiOrDesktop: () => true,
  };
}

async function testEnvelopeRoundTrip(): Promise<void> {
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
    encryption: 'data-key' as const,
    epoch: 1,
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
}

async function testTwoSyncCoresExchangeEdit(): Promise<void> {
  const bucket = new InMemoryObjectStore();
  const vaultId = 'smokevaultsync01';
  const bucketAddress = { endpoint: 'https://s3.smoke.test', region: 'us-east-1', bucket: 'smoke-bucket' };
  const cred = { accessKeyId: 'AKIA-SMOKE', secretAccessKey: 'SECRET-SMOKE' };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const diskA = new MemoryDisk();
  const diskB = new MemoryDisk();
  const secureStoreA = makeSecureStore();
  const secureStoreB = makeSecureStore();
  saveBucketCredential(secureStoreA, cred);
  saveBucketCredential(secureStoreB, cred);

  const coreA = createSyncCore({
    vaultId,
    bucketAddress,
    ports: {
      objectStore: bucket,
      localStore: new InMemoryLocalStore(),
      disk: diskA,
      secureStore: secureStoreA,
      platform: makePlatform(),
      editor: makeEditor(),
      clock: makeClock(),
      random: makeRandom(101),
      logger: makeNoopLogger(),
    },
  });

  const coreB = createSyncCore({
    vaultId,
    bucketAddress,
    ports: {
      objectStore: bucket,
      localStore: new InMemoryLocalStore(),
      disk: diskB,
      secureStore: secureStoreB,
      platform: makePlatform(),
      editor: makeEditor(),
      clock: makeClock(),
      random: makeRandom(202),
      logger: makeNoopLogger(),
    },
  });

  // Owner creates encrypted vault, invites device B, and approves its join request
  await coreA.members.createVault({ displayName: 'Alice Smoke', deviceName: 'Alice Node' });
  await coreA.start();
  const invite = await coreA.members.createInvite({ displayName: 'Bob Smoke', role: 'editor' });

  await coreB.members.submitJoinRequest(invite.qrPayload, 'Bob Node');
  await coreB.start();

  const pendingReqs = await coreA.members.refreshJoinRequests();
  assert.equal(pendingReqs.length, 1, 'expected owner to see 1 pending join request');
  await coreA.members.approve(invite.inviteId);

  // Device B receives grant, caches key ring, and starts active encrypted sync
  await coreB.onAppForeground();
  assert.equal(await coreB.members.pendingJoinStatus(), null, 'expected pending join to clear after approval');
  assert.ok(coreB.members.state()?.activeDevices.has(coreB.deviceId), 'expected device B to be an active member');

  // Create and edit a note on device A
  await diskA.write('Notes/hello.md', encoder.encode('# Hello\nFirst line\n'));
  await coreA.onDiskChange('Notes/hello.md');
  await diskA.write('Notes/hello.md', encoder.encode('# Hello\nFirst line\nEdited on A\n'));
  await coreA.onDiskChange('Notes/hello.md');

  // Flush encrypted batch from A to bucket and poll on B
  const uploadRes = await coreA.flushNow();
  assert.equal(uploadRes.uploaded, true, 'expected device A upload to succeed');
  assert.ok(uploadRes.seq !== undefined, 'expected uploaded sequence number');
  const wire = await bucket.get(updateKey(vaultId, coreA.deviceId, uploadRes.seq));
  assert.ok(wire !== null, 'expected encrypted batch in bucket');
  const decoded = decodeEnvelope(wire);
  assert.equal(decoded.header.encryption, 'data-key');
  assert.equal(decoded.header.epoch, 1);

  const pollRes = await coreB.pollNow();
  assert.ok(pollRes.batchesImported >= 1, 'expected device B to import encrypted batch');

  const textA = decoder.decode((await diskA.read('Notes/hello.md'))!);
  const textBBytes = await diskB.read('Notes/hello.md');
  assert.ok(textBBytes !== null, 'expected Notes/hello.md to exist on device B');
  const textB = decoder.decode(textBBytes);
  assert.equal(textB, textA, 'expected device B note text to equal device A');

  bucket.plaintextScan([
    'Hello', 'First line', 'Edited on A', 'Notes/hello.md',
    'Alice Smoke', 'Alice Node', 'Bob Smoke', 'Bob Node',
  ]);

  await coreA.stop();
  await coreB.stop();
}

async function main(): Promise<void> {
  await testEnvelopeRoundTrip();
  await testTwoSyncCoresExchangeEdit();
  console.log('core-smoke: PASS (envelope round-trip + two SyncCores synced edit in plain Node)');
}

main().catch((err) => {
  console.error('core-smoke: FAIL', err);
  process.exit(1);
});
