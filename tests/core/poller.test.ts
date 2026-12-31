import { LoroDoc } from 'loro-crdt';
import { NoteStore } from '../../src/core/model/note-store';
import { VaultModel } from '../../src/core/model/vault-model';
import {
  Clock,
  Logger,
  ObjectStore,
  PlatformEnv,
  Random,
  SecureStore,
} from '../../src/core/ports';
import { loadOrCreate } from '../../src/core/sync/device-identity';
import { BackupStatusObservable } from '../../src/core/sync/diagnostics';
import {
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  encodeEnvelope,
  updateKey,
} from '../../src/core/sync/envelope';
import {
  DEVICE_DISCOVERY_INTERVAL_MS,
  DOC_BATCHES_META_KEY,
  DocBatchesIndex,
  Poller,
  pollerCursorMetaKey,
} from '../../src/core/sync/poller';
import { BatchVerifier } from '../../src/core/sync/verifier';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';

function makeClock(initial = 1_000_000): Clock & { advance(ms: number): void } {
  let now = initial;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  };
}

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

function makeLogger(): Logger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function makePlatform(): PlatformEnv {
  return {
    isOnline: () => true,
    isWifiOrDesktop: () => true,
  };
}

function makeNoteUpdate(peer: bigint, text: string): Uint8Array {
  const doc = new LoroDoc();
  doc.setPeerId(peer);
  doc.getText('text').insert(0, text);
  doc.commit();
  return doc.export({ mode: 'update' });
}

function makeSignedBatch(opts: {
  vaultId: string;
  identity: ReturnType<typeof loadOrCreate>;
  seq: number;
  parts: Array<{ docId: string; bytes: Uint8Array }>;
  minReaderVersion?: number;
}): Uint8Array {
  const total = opts.parts.reduce((acc, p) => acc + p.bytes.length, 0);
  const payload = new Uint8Array(total);
  const headerParts = [];
  let offset = 0;
  for (const p of opts.parts) {
    payload.set(p.bytes, offset);
    headerParts.push({ docId: p.docId, offset, length: p.bytes.length });
    offset += p.bytes.length;
  }

  return encodeEnvelope(
    {
      kind: 'batch',
      formatVersion: opts.minReaderVersion ?? FORMAT_VERSION,
      minReaderVersion: opts.minReaderVersion ?? MIN_READER_VERSION,
      pluginVersion: '0.2.0',
      loroVersion: '1.21.1',
      encrypted: false,
      vaultId: opts.vaultId,
      deviceId: opts.identity.deviceId,
      publicKey: opts.identity.publicKey,
      seq: opts.seq,
      createdAt: 1000 + opts.seq,
      parts: headerParts,
    },
    payload,
    (b) => opts.identity.sign(b),
  );
}

describe('Poller', () => {
  it('advances startAfter cursors, skips own prefix, indexes docBatches, and drops unfetched payloads', async () => {
    const vaultId = 'vault-poller-1';
    const clock = makeClock();
    const store = new InMemoryObjectStore({ now: () => clock.now() });
    const localStore = new InMemoryLocalStore();

    const myIdentity = loadOrCreate(makeSecureStore(), vaultId, makeRandom(1));
    const remoteIdentity = loadOrCreate(makeSecureStore(), vaultId, makeRandom(2));

    const vault = new VaultModel(myIdentity.mainPeer);
    const noteStore = new NoteStore({
      localStore,
      mainPeer: myIdentity.mainPeer,
      clock,
    });
    const status = new BackupStatusObservable();
    const verifier = new BatchVerifier({ logger: makeLogger(), clock, status });

    const fetchedSet = new Set<string>(['doc-fetched']);
    const remoteEvents: Array<{ vaultChanged: boolean; docIds: string[] }> = [];

    // Spy on list calls to verify own prefix is never listed
    const listPrefixes: string[] = [];
    const spyStore: ObjectStore = {
      put: (k, b, o) => store.put(k, b, o),
      get: (k) => store.get(k),
      head: (k) => store.head(k),
      delete: (ks) => store.delete(ks),
      getBucketMetadata: () => store.getBucketMetadata(),
      list: (prefix, opts) => {
        listPrefixes.push(prefix);
        return store.list(prefix, opts);
      },
    };

    const poller = new Poller({
      vaultId,
      deviceId: myIdentity.deviceId,
      vault,
      noteStore,
      objectStore: spyStore,
      localStore,
      platform: makePlatform(),
      clock,
      logger: makeLogger(),
      status,
      verifier,
      isFetched: (docId) => fetchedSet.has(docId),
      onRemoteChanged: (ev) => {
        remoteEvents.push(ev);
      },
    });

    // Put an own batch (must be skipped)
    await store.put(
      updateKey(vaultId, myIdentity.deviceId, 1),
      makeSignedBatch({
        vaultId,
        identity: myIdentity,
        seq: 1,
        parts: [{ docId: 'doc-fetched', bytes: makeNoteUpdate(myIdentity.mainPeer, 'own') }],
      }),
    );

    // Put remote batch #1 touching vault + doc-fetched + doc-unfetched
    const remoteVault = new VaultModel(remoteIdentity.mainPeer);
    remoteVault.createFile('fetched.md', 'md', 'doc-fetched');
    remoteVault.createFile('unfetched.md', 'md', 'doc-unfetched');

    const batch1Key = updateKey(vaultId, remoteIdentity.deviceId, 1);
    await store.put(
      batch1Key,
      makeSignedBatch({
        vaultId,
        identity: remoteIdentity,
        seq: 1,
        parts: [
          { docId: VAULT_DOC_ID, bytes: remoteVault.export('update') },
          {
            docId: 'doc-fetched',
            bytes: makeNoteUpdate(remoteIdentity.mainPeer, 'Hello fetched'),
          },
          {
            docId: 'doc-unfetched',
            bytes: makeNoteUpdate(remoteIdentity.mainPeer, 'Secret unfetched'),
          },
        ],
      }),
    );

    const res1 = await poller.pollNow();
    expect(res1.batchesImported).toBe(1);
    expect(res1.vaultChanged).toBe(true);
    expect(res1.changedDocIds).toEqual(['doc-fetched']);
    expect(remoteEvents).toHaveLength(1);

    // Own prefix must never be listed
    expect(listPrefixes).not.toContain(`${vaultId}/updates/${myIdentity.deviceId}/`);

    // Vault doc imported both files
    expect(vault.hasDocId('doc-fetched')).toBe(true);
    expect(vault.hasDocId('doc-unfetched')).toBe(true);

    // Fetched note was imported; unfetched payload was dropped (D7)
    expect(await noteStore.has('doc-fetched')).toBe(true);
    const fetchedDoc = await noteStore.get('doc-fetched');
    expect(fetchedDoc.getText('text').toString()).toBe('Hello fetched');
    expect(await noteStore.has('doc-unfetched')).toBe(false);

    // Inverted index `docBatches` recorded ALL touched docs including unfetched
    const index = await localStore.get<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY);
    expect(index?.['doc-fetched']).toEqual([{ deviceId: remoteIdentity.deviceId, seq: 1 }]);
    expect(index?.['doc-unfetched']).toEqual([{ deviceId: remoteIdentity.deviceId, seq: 1 }]);
    expect(index?.[VAULT_DOC_ID]).toEqual([{ deviceId: remoteIdentity.deviceId, seq: 1 }]);

    // Cursor persisted at batch1Key
    expect(await localStore.get<string>('meta', pollerCursorMetaKey(remoteIdentity.deviceId))).toBe(
      batch1Key,
    );

    // Second poll with no new batches imports nothing
    const res2 = await poller.pollTick(false);
    expect(res2.batchesImported).toBe(0);

    await noteStore.close();
  });

  it('runs device-prefix discovery every 15 minutes during regular ticks and immediately on pollNow()', async () => {
    const vaultId = 'vault-poller-2';
    const clock = makeClock(5_000_000);
    const store = new InMemoryObjectStore({ now: () => clock.now() });
    const localStore = new InMemoryLocalStore();

    const myIdentity = loadOrCreate(makeSecureStore(), vaultId, makeRandom(10));
    const devA = loadOrCreate(makeSecureStore(), vaultId, makeRandom(11));
    const devB = loadOrCreate(makeSecureStore(), vaultId, makeRandom(12));

    let discoveryCalls = 0;
    const spyStore: ObjectStore = {
      put: (k, b, o) => store.put(k, b, o),
      get: (k) => store.get(k),
      head: (k) => store.head(k),
      delete: (ks) => store.delete(ks),
      getBucketMetadata: () => store.getBucketMetadata(),
      list: (prefix, opts) => {
        if (prefix === `${vaultId}/updates/` && opts?.delimiter === '/') {
          discoveryCalls += 1;
        }
        return store.list(prefix, opts);
      },
    };

    const vault = new VaultModel(myIdentity.mainPeer);
    const noteStore = new NoteStore({ localStore, mainPeer: myIdentity.mainPeer, clock });
    const status = new BackupStatusObservable();
    const verifier = new BatchVerifier({ logger: makeLogger(), clock, status });

    const poller = new Poller({
      vaultId,
      deviceId: myIdentity.deviceId,
      vault,
      noteStore,
      objectStore: spyStore,
      localStore,
      platform: makePlatform(),
      clock,
      logger: makeLogger(),
      status,
      verifier,
      isFetched: () => true,
    });

    await store.put(
      updateKey(vaultId, devA.deviceId, 1),
      makeSignedBatch({ vaultId, identity: devA, seq: 1, parts: [] }),
    );

    // First tick discovers devA
    const r1 = await poller.pollTick(false);
    expect(discoveryCalls).toBe(1);
    expect(r1.discoveredDevices).toEqual([devA.deviceId]);

    // Add devB 5 minutes later; regular tick does NOT rediscover yet
    clock.advance(5 * 60 * 1000);
    await store.put(
      updateKey(vaultId, devB.deviceId, 1),
      makeSignedBatch({ vaultId, identity: devB, seq: 1, parts: [] }),
    );
    const r2 = await poller.pollTick(false);
    expect(discoveryCalls).toBe(1);
    expect(r2.discoveredDevices).toEqual([devA.deviceId]);

    // Advance past 15-minute discovery interval -> discovers devB
    clock.advance(DEVICE_DISCOVERY_INTERVAL_MS);
    const r3 = await poller.pollTick(false);
    expect(discoveryCalls).toBe(2);
    expect(r3.discoveredDevices).toEqual([devA.deviceId, devB.deviceId].sort());

    // pollNow() always forces discovery immediately
    await poller.pollNow();
    expect(discoveryCalls).toBe(3);

    await noteStore.close();
  });

  it('enters read-only mode and stops importing when encountering minReaderVersion > FORMAT_VERSION', async () => {
    const vaultId = 'vault-poller-3';
    const clock = makeClock();
    const store = new InMemoryObjectStore({ now: () => clock.now() });
    const localStore = new InMemoryLocalStore();

    const myIdentity = loadOrCreate(makeSecureStore(), vaultId, makeRandom(20));
    const remoteIdentity = loadOrCreate(makeSecureStore(), vaultId, makeRandom(21));

    const vault = new VaultModel(myIdentity.mainPeer);
    const noteStore = new NoteStore({ localStore, mainPeer: myIdentity.mainPeer, clock });
    const status = new BackupStatusObservable();
    const verifier = new BatchVerifier({ logger: makeLogger(), clock, status });

    const poller = new Poller({
      vaultId,
      deviceId: myIdentity.deviceId,
      vault,
      noteStore,
      objectStore: store,
      localStore,
      platform: makePlatform(),
      clock,
      logger: makeLogger(),
      status,
      verifier,
      isFetched: () => true,
    });

    await store.put(
      updateKey(vaultId, remoteIdentity.deviceId, 1),
      makeSignedBatch({
        vaultId,
        identity: remoteIdentity,
        seq: 1,
        minReaderVersion: FORMAT_VERSION + 1,
        parts: [{ docId: 'doc-x', bytes: makeNoteUpdate(remoteIdentity.mainPeer, 'future') }],
      }),
    );

    const res = await poller.pollNow();
    expect(res.batchesImported).toBe(0);
    expect(verifier.isReadOnly()).toBe(true);
    expect(await noteStore.has('doc-x')).toBe(false);
    // Cursor must NOT advance past the unsupported batch
    expect(
      await localStore.get<string>('meta', pollerCursorMetaKey(remoteIdentity.deviceId)),
    ).toBeUndefined();

    await noteStore.close();
  });
});
