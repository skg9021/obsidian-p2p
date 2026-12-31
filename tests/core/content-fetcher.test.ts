import { LoroDoc } from 'loro-crdt';
import { sha256 } from '@noble/hashes/sha256';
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
import {
  encodeManifestEnvelope,
  encodeSnapshotEnvelope,
  versionVectorToRecord,
} from '../../src/core/sync/compactor';
import {
  ContentFetcher,
  ContentFetcherNotice,
  DownloadQueueState,
  OFFLINE_FETCH_NOTICE,
} from '../../src/core/sync/content-fetcher';
import { loadOrCreate } from '../../src/core/sync/device-identity';
import { BackupStatusObservable } from '../../src/core/sync/diagnostics';
import {
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  encodeEnvelope,
  manifestKey,
  snapshotKey,
  updateKey,
} from '../../src/core/sync/envelope';
import { Outbox } from '../../src/core/sync/outbox';
import {
  DOC_BATCHES_META_KEY,
  DocBatchesIndex,
  POLLER_DEVICES_META_KEY,
  pollerCursorMetaKey,
  pollerIndexedFromMetaKey,
} from '../../src/core/sync/poller';
import { BatchVerifier } from '../../src/core/sync/verifier';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';

function sha256Hex(bytes: Uint8Array): string {
  const digest = sha256(bytes);
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function makeClock(initial = 1_000_000): Clock {
  return {
    now: () => initial,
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

function makeRandom(seed = 1): Random {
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

function makeSignedBatch(opts: {
  vaultId: string;
  identity: ReturnType<typeof loadOrCreate>;
  seq: number;
  parts: Array<{ docId: string; bytes: Uint8Array }>;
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
      formatVersion: FORMAT_VERSION,
      minReaderVersion: MIN_READER_VERSION,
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

describe('ContentFetcher', () => {
  it('fetches snapshot + indexed tail batches only, skips unrelated batches, and prunes covered docBatches', async () => {
    const vaultId = 'fetchvault000001';
    const clock = makeClock();
    const backing = new InMemoryObjectStore({ now: () => clock.now() });
    const getKeys: string[] = [];
    const spyStore: ObjectStore = {
      put: (k, b, o) => backing.put(k, b, o),
      list: (p, o) => backing.list(p, o),
      head: (k) => backing.head(k),
      delete: (ks) => backing.delete(ks),
      getBucketMetadata: () => backing.getBucketMetadata(),
      get: async (k) => {
        getKeys.push(k);
        return backing.get(k);
      },
    };

    const remoteId = loadOrCreate(makeSecureStore(), vaultId, makeRandom(1));
    const localId = loadOrCreate(makeSecureStore(), vaultId, makeRandom(2));

    // Build doc-1: initial snapshot ("Base"), then tail edit (" + Tail") in seq 3
    const remoteDoc = new LoroDoc();
    remoteDoc.setPeerId(remoteId.mainPeer);
    remoteDoc.getText('text').insert(0, 'Base');
    remoteDoc.commit();
    const snapBytes = remoteDoc.export({ mode: 'snapshot' });
    const snapHash = sha256Hex(snapBytes);
    const snapVv = versionVectorToRecord(remoteDoc.version());
    const vvBeforeTail = remoteDoc.version();

    remoteDoc.getText('text').insert(4, ' + Tail');
    remoteDoc.commit();
    const tailBytes = remoteDoc.export({ mode: 'update', from: vvBeforeTail });

    // Store snapshot + manifest covering seq 1
    await backing.put(
      snapshotKey(vaultId, 'doc-1', snapHash),
      encodeSnapshotEnvelope({
        vaultId,
        identity: remoteId,
        snapshotBytes: snapBytes,
        createdAt: 100,
      }),
    );
    await backing.put(
      manifestKey(vaultId, remoteId.deviceId, 1),
      encodeManifestEnvelope({
        vaultId,
        identity: remoteId,
        manifestNum: 1,
        manifest: {
          docs: {
            [VAULT_DOC_ID]: { snapshot: 'v', vv: {}, covered: { [remoteId.deviceId]: 1 } },
            'doc-1': { snapshot: snapHash, vv: snapVv, covered: { [remoteId.deviceId]: 1 } },
          },
        },
        createdAt: 100,
      }),
    );

    // Put seq 1 (covered), seq 2 (unrelated doc-other), seq 3 (touches doc-1)
    await backing.put(
      updateKey(vaultId, remoteId.deviceId, 1),
      makeSignedBatch({ vaultId, identity: remoteId, seq: 1, parts: [] }),
    );
    await backing.put(
      updateKey(vaultId, remoteId.deviceId, 2),
      makeSignedBatch({
        vaultId,
        identity: remoteId,
        seq: 2,
        parts: [{ docId: 'doc-other', bytes: new Uint8Array([1, 2, 3]) }],
      }),
    );
    await backing.put(
      updateKey(vaultId, remoteId.deviceId, 3),
      makeSignedBatch({
        vaultId,
        identity: remoteId,
        seq: 3,
        parts: [{ docId: 'doc-1', bytes: tailBytes }],
      }),
    );

    // Local device already polled remoteId up to seq 3 and recorded docBatches
    const localStore = new InMemoryLocalStore();
    await localStore.put('meta', POLLER_DEVICES_META_KEY, [remoteId.deviceId]);
    await localStore.put(
      'meta',
      pollerCursorMetaKey(remoteId.deviceId),
      updateKey(vaultId, remoteId.deviceId, 3),
    );
    await localStore.put<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY, {
      'doc-1': [
        { deviceId: remoteId.deviceId, seq: 1 }, // covered by manifest -> should be pruned
        { deviceId: remoteId.deviceId, seq: 3 },
      ],
    });

    const vault = new VaultModel(localId.mainPeer);
    vault.createFile('Note.md', 'md', 'doc-1');
    const noteStore = new NoteStore({ localStore, mainPeer: localId.mainPeer, clock });
    const outbox = new Outbox(localStore, clock);
    const verifier = new BatchVerifier({
      logger: makeLogger(),
      clock,
      status: new BackupStatusObservable(),
    });
    const fetched = new Set<string>();
    let invalidatedCount = 0;

    const fetcher = new ContentFetcher({
      vaultId,
      vault,
      noteStore,
      outbox,
      objectStore: spyStore,
      localStore,
      platform: { isOnline: () => true, isWifiOrDesktop: () => true },
      logger: makeLogger(),
      verifier,
      getFetchedDocs: () => fetched,
      markFetched: (id) => fetched.add(id),
      unmarkFetched: (id) => fetched.delete(id),
      onViewInvalidated: async () => {
        invalidatedCount += 1;
      },
    });

    const ok = await fetcher.fetch('doc-1');
    expect(ok).toBe(true);
    expect(fetched.has('doc-1')).toBe(true);
    expect(invalidatedCount).toBe(1);

    const doc = await noteStore.get('doc-1');
    expect(doc.getText('text').toString()).toBe('Base + Tail');

    // Must NOT have downloaded unrelated seq 2 or already-covered seq 1
    expect(getKeys).not.toContain(updateKey(vaultId, remoteId.deviceId, 1));
    expect(getKeys).not.toContain(updateKey(vaultId, remoteId.deviceId, 2));
    expect(getKeys).toContain(updateKey(vaultId, remoteId.deviceId, 3));

    // Covered seq 1 entry pruned from docBatches
    const pruned = await localStore.get<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY);
    expect(pruned?.['doc-1']).toEqual([{ deviceId: remoteId.deviceId, seq: 3 }]);

    await noteStore.close();
  });

  it('falls back to covered ?? 0 for brand-new unindexed devices and deduplicates single-flight fetches', async () => {
    const vaultId = 'fetchvault000002';
    const clock = makeClock();
    const backing = new InMemoryObjectStore({ now: () => clock.now() });
    let batchGetCalls = 0;
    const spyStore: ObjectStore = {
      put: (k, b, o) => backing.put(k, b, o),
      list: (p, o) => backing.list(p, o),
      head: (k) => backing.head(k),
      delete: (ks) => backing.delete(ks),
      getBucketMetadata: () => backing.getBucketMetadata(),
      get: async (k) => {
        if (k.includes('/updates/')) {
          batchGetCalls += 1;
          // Yield a microtask so concurrent fetches overlap
          await Promise.resolve();
        }
        return backing.get(k);
      },
    };

    const remoteId = loadOrCreate(makeSecureStore(), vaultId, makeRandom(10));
    const localId = loadOrCreate(makeSecureStore(), vaultId, makeRandom(11));

    const remoteDoc = new LoroDoc();
    remoteDoc.setPeerId(remoteId.mainPeer);
    remoteDoc.getText('text').insert(0, 'From unindexed device');
    remoteDoc.commit();

    await backing.put(
      updateKey(vaultId, remoteId.deviceId, 1),
      makeSignedBatch({
        vaultId,
        identity: remoteId,
        seq: 1,
        parts: [{ docId: 'doc-new', bytes: remoteDoc.export({ mode: 'update' }) }],
      }),
    );

    // Brand-new device with empty LocalStore (no poller cursor, no docBatches)
    const localStore = new InMemoryLocalStore();
    const vault = new VaultModel(localId.mainPeer);
    vault.createFile('New.md', 'md', 'doc-new');
    const noteStore = new NoteStore({ localStore, mainPeer: localId.mainPeer, clock });
    const outbox = new Outbox(localStore, clock);
    const verifier = new BatchVerifier({
      logger: makeLogger(),
      clock,
      status: new BackupStatusObservable(),
    });
    const fetched = new Set<string>();

    const fetcher = new ContentFetcher({
      vaultId,
      vault,
      noteStore,
      outbox,
      objectStore: spyStore,
      localStore,
      platform: { isOnline: () => true, isWifiOrDesktop: () => true },
      logger: makeLogger(),
      verifier,
      getFetchedDocs: () => fetched,
      markFetched: (id) => fetched.add(id),
      unmarkFetched: (id) => fetched.delete(id),
      onViewInvalidated: async () => undefined,
    });

    // Two concurrent fetches of the same docId must share a single download
    const [r1, r2] = await Promise.all([fetcher.fetch('doc-new'), fetcher.fetch('doc-new')]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(batchGetCalls).toBe(1);

    const doc = await noteStore.get('doc-new');
    expect(doc.getText('text').toString()).toBe('From unindexed device');

    await noteStore.close();
  });

  it('emits "Connect to fetch." offline and leaves placeholder untouched', async () => {
    const vaultId = 'fetchvault000003';
    const clock = makeClock();
    const backing = new InMemoryObjectStore({ now: () => clock.now() });
    const localStore = new InMemoryLocalStore();
    const vault = new VaultModel(1n);
    vault.createFile('Offline.md', 'md', 'doc-off');
    const noteStore = new NoteStore({ localStore, mainPeer: 1n, clock });
    const outbox = new Outbox(localStore, clock);
    const verifier = new BatchVerifier({
      logger: makeLogger(),
      clock,
      status: new BackupStatusObservable(),
    });
    const fetched = new Set<string>();
    const notices: ContentFetcherNotice[] = [];

    const fetcher = new ContentFetcher({
      vaultId,
      vault,
      noteStore,
      outbox,
      objectStore: backing,
      localStore,
      platform: { isOnline: () => false, isWifiOrDesktop: () => true },
      logger: makeLogger(),
      verifier,
      getFetchedDocs: () => fetched,
      markFetched: (id) => fetched.add(id),
      unmarkFetched: (id) => fetched.delete(id),
      onViewInvalidated: async () => undefined,
      onNotice: (n) => notices.push(n),
    });

    const ok = await fetcher.fetch('doc-off');
    expect(ok).toBe(false);
    expect(fetched.has('doc-off')).toBe(false);
    expect(notices).toEqual([
      { kind: 'offline-fetch', docId: 'doc-off', message: OFFLINE_FETCH_NOTICE },
    ]);

    await noteStore.close();
  });

  it('runs Keep full copy at concurrency 2 in foreground and supports outbox-guarded Free up space', async () => {
    const vaultId = 'fetchvault000004';
    const clock = makeClock();
    const backing = new InMemoryObjectStore({ now: () => clock.now() });
    let activeLists = 0;
    let maxObservedConcurrency = 0;

    const spyStore: ObjectStore = {
      put: (k, b, o) => backing.put(k, b, o),
      head: (k) => backing.head(k),
      delete: (ks) => backing.delete(ks),
      getBucketMetadata: () => backing.getBucketMetadata(),
      get: (k) => backing.get(k),
      list: async (p, o) => {
        activeLists += 1;
        if (activeLists > maxObservedConcurrency) {
          maxObservedConcurrency = activeLists;
        }
        await new Promise((r) => setTimeout(r, 5));
        try {
          return await backing.list(p, o);
        } finally {
          activeLists -= 1;
        }
      },
    };

    const localStore = new InMemoryLocalStore();
    const vault = new VaultModel(1n);
    for (let i = 1; i <= 4; i++) {
      vault.createFile(`Note${i}.md`, 'md', `doc-${i}`);
    }
    const noteStore = new NoteStore({ localStore, mainPeer: 1n, clock });
    const outbox = new Outbox(localStore, clock);
    const verifier = new BatchVerifier({
      logger: makeLogger(),
      clock,
      status: new BackupStatusObservable(),
    });
    const fetched = new Set<string>();
    const queueStates: DownloadQueueState[] = [];

    const fetcher = new ContentFetcher({
      vaultId,
      vault,
      noteStore,
      outbox,
      objectStore: spyStore,
      localStore,
      platform: { isOnline: () => true, isWifiOrDesktop: () => true },
      logger: makeLogger(),
      verifier,
      getFetchedDocs: () => fetched,
      markFetched: (id) => fetched.add(id),
      unmarkFetched: (id) => fetched.delete(id),
      onViewInvalidated: async () => undefined,
      onQueueChange: (s) => queueStates.push(s),
    });

    // Enable Keep full copy -> fetches all 4 docs at concurrency <= 2
    fetcher.setKeepFullCopy(true);
    await fetcher.waitForQueueIdle();

    expect(fetched.size).toBe(4);
    expect(maxObservedConcurrency).toBeLessThanOrEqual(2);
    expect(queueStates.some((s) => s.active > 0)).toBe(true);
    expect(queueStates[queueStates.length - 1].completed).toBe(4);

    // Put a pending outbox entry for doc-1, none for doc-2
    await outbox.append({ docId: 'doc-1', bytes: new Uint8Array([9]) });

    const freeRes = await fetcher.freeUpSpace(['doc-1', 'doc-2']);
    expect(freeRes.skipped).toEqual(['doc-1']);
    expect(freeRes.freed).toEqual(['doc-2']);

    // doc-1 remains fetched; doc-2 dropped from NoteStore and unmarked
    expect(fetched.has('doc-1')).toBe(true);
    expect(fetched.has('doc-2')).toBe(false);
    expect(await noteStore.has('doc-2')).toBe(false);

    await noteStore.close();
  });

  it('scans unindexed gap below poller:indexedFrom once, indexes docBatches, and uses fast path on subsequent fetches', async () => {
    const vaultId = 'fetchvault000005';
    const clock = makeClock();
    const backing = new InMemoryObjectStore({ now: () => clock.now() });
    const getKeys: string[] = [];
    const spyStore: ObjectStore = {
      put: (k, b, o) => backing.put(k, b, o),
      list: (p, o) => backing.list(p, o),
      head: (k) => backing.head(k),
      delete: (ks) => backing.delete(ks),
      getBucketMetadata: () => backing.getBucketMetadata(),
      get: async (k) => {
        getKeys.push(k);
        return backing.get(k);
      },
    };

    const remoteId = loadOrCreate(makeSecureStore(), vaultId, makeRandom(51));
    const localId = loadOrCreate(makeSecureStore(), vaultId, makeRandom(52));

    const makeNoteUpdate = (text: string): Uint8Array => {
      const d = new LoroDoc();
      d.setPeerId(remoteId.mainPeer);
      d.getText('text').insert(0, text);
      d.commit();
      return d.export({ mode: 'update' });
    };

    // seq 1 touches doc-a, seq 2 touches doc-b, seq 3 touches unrelated doc-c
    await backing.put(
      updateKey(vaultId, remoteId.deviceId, 1),
      makeSignedBatch({
        vaultId,
        identity: remoteId,
        seq: 1,
        parts: [{ docId: 'doc-a', bytes: makeNoteUpdate('Still in Progress Tasks body') }],
      }),
    );
    await backing.put(
      updateKey(vaultId, remoteId.deviceId, 2),
      makeSignedBatch({
        vaultId,
        identity: remoteId,
        seq: 2,
        parts: [{ docId: 'doc-b', bytes: makeNoteUpdate('Second uncompacted note') }],
      }),
    );
    await backing.put(
      updateKey(vaultId, remoteId.deviceId, 3),
      makeSignedBatch({
        vaultId,
        identity: remoteId,
        seq: 3,
        parts: [{ docId: 'doc-c', bytes: makeNoteUpdate('Unrelated note') }],
      }),
    );

    // Manifest covers vault up to seq 3, but neither doc-a nor doc-b was compacted
    await backing.put(
      manifestKey(vaultId, remoteId.deviceId, 1),
      encodeManifestEnvelope({
        vaultId,
        identity: remoteId,
        manifestNum: 1,
        manifest: {
          docs: {
            [VAULT_DOC_ID]: { snapshot: 'v', vv: {}, covered: { [remoteId.deviceId]: 3 } },
          },
        },
        createdAt: 100,
      }),
    );

    // Simulate fresh device after catchUpVault(): cursor = seq 3, indexedFrom = 3, empty docBatches
    const localStore = new InMemoryLocalStore();
    await localStore.put('meta', POLLER_DEVICES_META_KEY, [remoteId.deviceId]);
    await localStore.put(
      'meta',
      pollerCursorMetaKey(remoteId.deviceId),
      updateKey(vaultId, remoteId.deviceId, 3),
    );
    await localStore.put('meta', pollerIndexedFromMetaKey(remoteId.deviceId), 3);

    const vault = new VaultModel(localId.mainPeer);
    vault.createFile('Still in Progress Tasks.md', 'md', 'doc-a');
    vault.createFile('Second.md', 'md', 'doc-b');
    const noteStore = new NoteStore({ localStore, mainPeer: localId.mainPeer, clock });
    const outbox = new Outbox(localStore, clock);
    const verifier = new BatchVerifier({
      logger: makeLogger(),
      clock,
      status: new BackupStatusObservable(),
    });
    const fetched = new Set<string>();

    const fetcher = new ContentFetcher({
      vaultId,
      vault,
      noteStore,
      outbox,
      objectStore: spyStore,
      localStore,
      platform: { isOnline: () => true, isWifiOrDesktop: () => true },
      logger: makeLogger(),
      verifier,
      getFetchedDocs: () => fetched,
      markFetched: (id) => fetched.add(id),
      unmarkFetched: (id) => fetched.delete(id),
      onViewInvalidated: async () => undefined,
    });

    // First fetch scans the unindexed gap (0, 3], restores doc-a, indexes doc-b, and lowers floor to 0
    expect(await fetcher.fetch('doc-a')).toBe(true);
    expect((await noteStore.get('doc-a')).getText('text').toString()).toBe(
      'Still in Progress Tasks body',
    );
    expect(await localStore.get<number>('meta', pollerIndexedFromMetaKey(remoteId.deviceId))).toBe(
      0,
    );

    // Second fetch for doc-b MUST hit the fast docBatches path and download ONLY seq 2
    getKeys.length = 0;
    expect(await fetcher.fetch('doc-b')).toBe(true);
    expect((await noteStore.get('doc-b')).getText('text').toString()).toBe(
      'Second uncompacted note',
    );
    expect(getKeys).toContain(updateKey(vaultId, remoteId.deviceId, 2));
    expect(getKeys).not.toContain(updateKey(vaultId, remoteId.deviceId, 1));
    expect(getKeys).not.toContain(updateKey(vaultId, remoteId.deviceId, 3));

    await noteStore.close();
  });

  it('self-heals pre-fix onboarded device missing poller:indexedFrom when note has no snapshot and no docBatches', async () => {
    const vaultId = 'fetchvault000006';
    const clock = makeClock();
    const backing = new InMemoryObjectStore({ now: () => clock.now() });
    const remoteId = loadOrCreate(makeSecureStore(), vaultId, makeRandom(61));
    const localId = loadOrCreate(makeSecureStore(), vaultId, makeRandom(62));

    const d = new LoroDoc();
    d.setPeerId(remoteId.mainPeer);
    d.getText('text').insert(0, 'Recovered from pre-fix gap');
    d.commit();

    await backing.put(
      updateKey(vaultId, remoteId.deviceId, 1),
      makeSignedBatch({
        vaultId,
        identity: remoteId,
        seq: 1,
        parts: [{ docId: 'doc-legacy-gap', bytes: d.export({ mode: 'update' }) }],
      }),
    );

    // Pre-fix device: has poller:cursor = seq 1, NO poller:indexedFrom, NO docBatches entry
    const localStore = new InMemoryLocalStore();
    await localStore.put('meta', POLLER_DEVICES_META_KEY, [remoteId.deviceId]);
    await localStore.put(
      'meta',
      pollerCursorMetaKey(remoteId.deviceId),
      updateKey(vaultId, remoteId.deviceId, 1),
    );

    const vault = new VaultModel(localId.mainPeer);
    vault.createFile('Tasks.md', 'md', 'doc-legacy-gap');
    const noteStore = new NoteStore({ localStore, mainPeer: localId.mainPeer, clock });
    const outbox = new Outbox(localStore, clock);
    const verifier = new BatchVerifier({
      logger: makeLogger(),
      clock,
      status: new BackupStatusObservable(),
    });
    const fetched = new Set<string>();

    const fetcher = new ContentFetcher({
      vaultId,
      vault,
      noteStore,
      outbox,
      objectStore: backing,
      localStore,
      platform: { isOnline: () => true, isWifiOrDesktop: () => true },
      logger: makeLogger(),
      verifier,
      getFetchedDocs: () => fetched,
      markFetched: (id) => fetched.add(id),
      unmarkFetched: (id) => fetched.delete(id),
      onViewInvalidated: async () => undefined,
    });

    expect(await fetcher.fetch('doc-legacy-gap')).toBe(true);
    expect((await noteStore.get('doc-legacy-gap')).getText('text').toString()).toBe(
      'Recovered from pre-fix gap',
    );
    expect(await localStore.get<number>('meta', pollerIndexedFromMetaKey(remoteId.deviceId))).toBe(
      0,
    );

    await noteStore.close();
  });
});
