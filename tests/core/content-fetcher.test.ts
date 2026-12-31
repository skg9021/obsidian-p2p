import { LoroDoc } from 'loro-crdt';
import { sha256 } from '@noble/hashes/sha256';
import { KeyRing, dataKey, sealBlob, sealPayload } from '../../src/core/members/crypto';
import type { MemberState } from '../../src/core/members/log';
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
  blobKey,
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
      encryption: 'data-key',
      epoch: 1,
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

    const remoteId = loadOrCreate(makeSecureStore(), makeRandom(1));
    const localId = loadOrCreate(makeSecureStore(), makeRandom(2));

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

    const remoteId = loadOrCreate(makeSecureStore(), makeRandom(10));
    const localId = loadOrCreate(makeSecureStore(), makeRandom(11));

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

    const remoteId = loadOrCreate(makeSecureStore(), makeRandom(51));
    const localId = loadOrCreate(makeSecureStore(), makeRandom(52));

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
    const remoteId = loadOrCreate(makeSecureStore(), makeRandom(61));
    const localId = loadOrCreate(makeSecureStore(), makeRandom(62));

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

  it('decrypts encrypted snapshots and R2-verified tail batches with once-per-fetch key-ring refresh and rejects undecryptable snapshots', async () => {
    const vaultId = 'fetchvault000007', clock = makeClock(), backing = new InMemoryObjectStore({ now: () => clock.now() }), listPrefixes: string[] = [];
    const spyStore: ObjectStore = {
      put: (k, b, o) => backing.put(k, b, o), get: (k) => backing.get(k), head: (k) => backing.head(k),
      delete: (ks) => backing.delete(ks), getBucketMetadata: () => backing.getBucketMetadata(),
      list: (p, o) => { listPrefixes.push(p); return backing.list(p, o); },
    };
    const remoteId = loadOrCreate(makeSecureStore(), makeRandom(71)), localId = loadOrCreate(makeSecureStore(), makeRandom(72)), rogueId = loadOrCreate(makeSecureStore(), makeRandom(73));
    const sec1 = new Uint8Array(32).fill(0x41), sec2 = new Uint8Array(32).fill(0x42), key2 = dataKey(vaultId, 2, sec2);
    const ring1: KeyRing = { vaultId, secrets: [{ epoch: 1, secret: sec1 }] }, ring12: KeyRing = { vaultId, secrets: [{ epoch: 1, secret: sec1 }, { epoch: 2, secret: sec2 }] };
    const memberState: MemberState = {
      genesisHash: 'g0', persons: new Map([['p1', { personId: 'p1', displayName: 'Alice', role: 'owner' }]]),
      knownDevices: new Map([[remoteId, 'R'], [localId, 'L']].map(([d, n]) => { const id = d as ReturnType<typeof loadOrCreate>; return [id.deviceId, { deviceId: id.deviceId, publicKey: id.publicKey, deviceName: n as string, personId: 'p1' }]; })),
      activeDevices: new Set([remoteId.deviceId, localId.deviceId]), owners: new Set([remoteId.deviceId]), removed: {},
      epoch: { n: 2, recipients: [remoteId.deviceId, localId.deviceId], entryHash: 'e2' },
    };

    const doc = new LoroDoc(); doc.setPeerId(remoteId.mainPeer); doc.getText('text').insert(0, 'Encrypted Base'); doc.commit();
    const snapBytes = doc.export({ mode: 'snapshot' }), snapWire = encodeSnapshotEnvelope({ vaultId, identity: remoteId, snapshotBytes: snapBytes, createdAt: 100, keyRing: ring12, epoch: 2, random: makeRandom(74) }), snapHash = sha256Hex(snapWire), vv = versionVectorToRecord(doc.version()), beforeTail = doc.version();
    doc.getText('text').insert(14, ' + Tail'); doc.commit();
    const tailBytes = doc.export({ mode: 'update', from: beforeTail });
    const spoofDoc = new LoroDoc(); spoofDoc.setPeerId(rogueId.mainPeer); spoofDoc.getText('text').insert(0, 'SPOOF'); spoofDoc.commit();

    await backing.put(snapshotKey(vaultId, 'doc-enc', snapHash), snapWire);
    await backing.put(manifestKey(vaultId, remoteId.deviceId, 1), encodeManifestEnvelope({
      vaultId, identity: remoteId, manifestNum: 1, createdAt: 100, keyRing: ring1, epoch: 1, random: makeRandom(75),
      manifest: { docs: { [VAULT_DOC_ID]: { snapshot: 'v', vv: {}, covered: { [remoteId.deviceId]: 1 } }, 'doc-enc': { snapshot: snapHash, vv, covered: { [remoteId.deviceId]: 1 } } } },
    }));
    const mkEncBatch = (seq: number, bytes: Uint8Array, seed: number) => encodeEnvelope(
      {
        kind: 'batch', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion: '0.2.0', loroVersion: '1.21.1',
        encryption: 'data-key', epoch: 2, vaultId, deviceId: remoteId.deviceId, publicKey: remoteId.publicKey, seq, createdAt: 100 + seq,
        parts: [{ docId: 'doc-enc', offset: 0, length: bytes.length }],
      },
      (raw) => sealPayload(key2, bytes, raw, makeRandom(seed)), (b) => remoteId.sign(b),
    );
    await backing.put(updateKey(vaultId, remoteId.deviceId, 2), mkEncBatch(2, tailBytes, 76));
    await backing.put(updateKey(vaultId, remoteId.deviceId, 3), mkEncBatch(3, spoofDoc.export({ mode: 'update' }), 77));
    expect(() => backing.plaintextScan(['Encrypted Base', '+ Tail'])).not.toThrow();

    const localStore = new InMemoryLocalStore(), vault = new VaultModel(localId.mainPeer), outbox = new Outbox(localStore, clock);
    await localStore.put('meta', 'contiguousAcceptedSeq', { [remoteId.deviceId]: 3 });
    await localStore.put<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY, { 'doc-enc': [{ deviceId: remoteId.deviceId, seq: 2 }, { deviceId: remoteId.deviceId, seq: 3 }] });
    vault.createFile('Secret.md', 'md', 'doc-enc');
    const noteStore = new NoteStore({ localStore, mainPeer: localId.mainPeer, clock }), fetched = new Set<string>(), fetched2 = new Set<string>();
    let refreshCalls = 0;
    const common = { vaultId, vault, noteStore, outbox, localStore, platform: { isOnline: () => true, isWifiOrDesktop: () => true }, logger: makeLogger(), verifier: new BatchVerifier({ logger: makeLogger(), clock, status: new BackupStatusObservable() }), onViewInvalidated: async () => undefined };

    const fetcher = new ContentFetcher({
      ...common, objectStore: spyStore, getFetchedDocs: () => fetched, markFetched: (id) => fetched.add(id), unmarkFetched: (id) => fetched.delete(id),
      getKeyRing: () => ring1, refreshKeyRing: async () => { refreshCalls += 1; return ring12; }, getMemberState: () => memberState, getAdoptedCutoffs: () => ({}),
    });
    expect([await fetcher.fetch('doc-enc'), refreshCalls]).toEqual([true, 1]);
    expect(listPrefixes).not.toContain(`${vaultId}/updates/`);
    expect((await noteStore.get('doc-enc')).getText('text').toString()).toBe('Encrypted Base + Tail');

    const fetcher2 = new ContentFetcher({
      ...common, objectStore: backing, getFetchedDocs: () => fetched2, markFetched: (id) => fetched2.add(id), unmarkFetched: (id) => fetched2.delete(id),
      getKeyRing: () => ring1, refreshKeyRing: async () => ring1,
    });
    expect([await fetcher2.fetch('doc-enc'), fetched2.has('doc-enc')]).toEqual([false, false]);
    await noteStore.close();
  });

  it('decrypts blobs via openBlob with no-key refresh retry and rejects hash-mismatch and bad-auth', async () => {
    const vaultId = 'fetchvault000008', clock = makeClock(), backing = new InMemoryObjectStore({ now: () => clock.now() }), localStore = new InMemoryLocalStore();
    const vault = new VaultModel(1n), noteStore = new NoteStore({ localStore, mainPeer: 1n, clock }), outbox = new Outbox(localStore, clock);
    const warns: Array<Record<string, unknown>> = [], logger: Logger = { debug: () => undefined, info: () => undefined, error: () => undefined, warn: (_m, meta) => { if (meta) warns.push(meta); } };
    const sec1 = new Uint8Array(32).fill(0x51), sec2 = new Uint8Array(32).fill(0x52), sec3 = new Uint8Array(32).fill(0x53);
    const ring1: KeyRing = { vaultId, secrets: [{ epoch: 1, secret: sec1 }] }, ring12: KeyRing = { vaultId, secrets: [{ epoch: 1, secret: sec1 }, { epoch: 2, secret: sec2 }] };
    const plain = new TextEncoder().encode('Secret attachment payload');
    const goodHash = sha256Hex(plain), wrongHash = sha256Hex(new Uint8Array([1, 2, 3])), badHash = sha256Hex(new Uint8Array([4, 5, 6])), ep3Hash = sha256Hex(new Uint8Array([7, 8, 9]));
    await backing.put(blobKey(vaultId, goodHash), sealBlob(dataKey(vaultId, 2, sec2), 2, plain, blobKey(vaultId, goodHash), makeRandom(81)));
    await backing.put(blobKey(vaultId, wrongHash), sealBlob(dataKey(vaultId, 1, sec1), 1, plain, blobKey(vaultId, wrongHash), makeRandom(82)));
    const corrupted = sealBlob(dataKey(vaultId, 1, sec1), 1, plain, blobKey(vaultId, badHash), makeRandom(83));
    corrupted[corrupted.length - 1] ^= 0xff;
    await backing.put(blobKey(vaultId, badHash), corrupted);
    await backing.put(blobKey(vaultId, ep3Hash), sealBlob(dataKey(vaultId, 3, sec3), 3, new Uint8Array([7, 8, 9]), blobKey(vaultId, ep3Hash), makeRandom(84)));

    let refreshCalls = 0; const fetched = new Set<string>();
    const fetcher = new ContentFetcher({
      vaultId, vault, noteStore, outbox, objectStore: backing, localStore, platform: { isOnline: () => true, isWifiOrDesktop: () => true },
      logger, verifier: new BatchVerifier({ logger, clock, status: new BackupStatusObservable() }),
      getFetchedDocs: () => fetched, markFetched: (id) => fetched.add(id), unmarkFetched: (id) => fetched.delete(id), onViewInvalidated: async () => undefined,
      getKeyRing: () => ring1, refreshKeyRing: async () => { refreshCalls += 1; return ring12; },
    });
    expect(await fetcher.fetchBlob(goodHash)).toEqual(plain);
    expect([refreshCalls, await fetcher.fetchBlob(goodHash)]).toEqual([1, plain]);
    expect([refreshCalls, await fetcher.fetchBlob(wrongHash), await fetcher.fetchBlob(badHash), await fetcher.fetchBlob(ep3Hash), refreshCalls]).toEqual([1, null, null, null, 2]);
    expect(warns.map((w) => w.reason)).toEqual(['hash-mismatch', 'bad-auth', 'no-key']);
    await noteStore.close();
  });
});
