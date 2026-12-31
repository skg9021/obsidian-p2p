import { KeyRing, dataKey, openPayload, sealPayload } from '../../src/core/members/crypto';
import type { MemberState } from '../../src/core/members/log';
import { NoteStore } from '../../src/core/model/note-store';
import { VaultModel } from '../../src/core/model/vault-model';
import {
  Clock,
  EditorPort,
  Logger,
  ObjectStore,
  ObjectStoreError,
  PlatformEnv,
  Random,
  SecureStore,
} from '../../src/core/ports';
import { createSyncCore } from '../../src/core/sync-core';
import {
  COMPACTION_BATCH_THRESHOLD,
  COMPACTION_INTERVAL_MS,
  Compactor,
  META_LAST_MANIFEST_NUM_KEY,
  catchUpVault,
  encodeManifestEnvelope,
  loadMergedManifest,
} from '../../src/core/sync/compactor';
import { loadOrCreate } from '../../src/core/sync/device-identity';
import { BackupStatusObservable } from '../../src/core/sync/diagnostics';
import {
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  decodeEnvelope,
  encodeEnvelope,
  manifestKey,
  snapshotKey,
  updateKey,
} from '../../src/core/sync/envelope';
import { Outbox } from '../../src/core/sync/outbox';
import { POLLER_DEVICES_META_KEY } from '../../src/core/sync/poller';
import { Uploader } from '../../src/core/sync/uploader';
import { BatchVerifier } from '../../src/core/sync/verifier';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';
import { MemoryDisk } from '../../src/core/testing/memory-disk';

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

function createCompactorHarness(opts?: {
  objectStore?: ObjectStore;
  wifiOrDesktop?: boolean;
  online?: boolean;
  seed?: number;
}) {
  const vaultId = 'compactvault0001';
  const clock = makeClock();
  const store = opts?.objectStore ?? new InMemoryObjectStore({ now: () => clock.now() });
  const localStore = new InMemoryLocalStore();
  const identity = loadOrCreate(makeSecureStore(), makeRandom(opts?.seed ?? 7));
  const vault = new VaultModel(identity.mainPeer);
  const outbox = new Outbox(localStore, clock);
  const noteStore = new NoteStore({
    localStore,
    mainPeer: identity.mainPeer,
    clock,
  });
  const status = new BackupStatusObservable();
  const logger = makeLogger();
  const verifier = new BatchVerifier({ logger, clock, status });
  const fetched = new Set<string>();
  const platform: PlatformEnv = {
    isOnline: () => opts?.online ?? true,
    isWifiOrDesktop: () => opts?.wifiOrDesktop ?? true,
  };

  const compactor = new Compactor({
    vaultId,
    identity,
    vault,
    noteStore,
    outbox,
    objectStore: store,
    localStore,
    platform,
    clock,
    logger,
    verifier,
    getFetchedDocs: () => fetched,
  });

  return {
    vaultId,
    clock,
    store,
    localStore,
    identity,
    vault,
    outbox,
    noteStore,
    status,
    logger,
    verifier,
    fetched,
    compactor,
  };
}

describe('Compactor', () => {
  it('writes snapshots create-only before manifest, writes manifest last, and never deletes bucket objects', async () => {
    const backing = new InMemoryObjectStore();
    const putOrder: string[] = [];
    let deleteCalls = 0;

    const spyStore: ObjectStore = {
      async put(key, body, opts) {
        putOrder.push(key);
        return backing.put(key, body, opts);
      },
      get: (k) => backing.get(k),
      list: (p, o) => backing.list(p, o),
      head: (k) => backing.head(k),
      delete: (ks) => {
        deleteCalls += 1;
        return backing.delete(ks);
      },
      getBucketMetadata: () => backing.getBucketMetadata(),
    };

    const h = createCompactorHarness({ objectStore: spyStore });
    h.vault.createFile('NoteA.md', 'md', 'doc-a');
    const docA = await h.noteStore.get('doc-a');
    docA.getText('text').insert(0, 'Hello Compaction');
    docA.commit();
    h.fetched.add('doc-a');

    const res = await h.compactor.compactNow();
    expect(res.compacted).toBe(true);
    expect(res.manifestNum).toBe(1);
    expect(res.compactedDocIds).toEqual([VAULT_DOC_ID, 'doc-a']);

    const vaultSnapIdx = putOrder.findIndex((k) => k.includes('/snapshots/docs/vault/'));
    const docASnapIdx = putOrder.findIndex((k) => k.includes('/snapshots/docs/doc-a/'));
    const manifestIdx = putOrder.findIndex((k) => k.includes('/snapshots/manifest/'));

    expect(vaultSnapIdx).toBeGreaterThanOrEqual(0);
    expect(docASnapIdx).toBeGreaterThan(vaultSnapIdx);
    expect(manifestIdx).toBeGreaterThan(docASnapIdx);
    expect(putOrder.some((k) => k.includes('/mirror/'))).toBe(false);

    // Compactor never deletes bucket objects
    expect(deleteCalls).toBe(0);

    await h.noteStore.close();
  });

  it('leaves readers safe on prior manifest if a crash occurs between snapshot upload and manifest write', async () => {
    const backing = new InMemoryObjectStore();
    let failManifestWrite = false;

    const crashingStore: ObjectStore = {
      async put(key, body, opts) {
        if (failManifestWrite && key.includes('/snapshots/manifest/')) {
          throw new ObjectStoreError('put', 503, 'Simulated crash before manifest write');
        }
        return backing.put(key, body, opts);
      },
      get: (k) => backing.get(k),
      list: (p, o) => backing.list(p, o),
      head: (k) => backing.head(k),
      delete: (ks) => backing.delete(ks),
      getBucketMetadata: () => backing.getBucketMetadata(),
    };

    const h = createCompactorHarness({ objectStore: crashingStore });
    h.vault.createFile('v1.md', 'md', 'doc-v1');
    const doc1 = await h.noteStore.get('doc-v1');
    doc1.getText('text').insert(0, 'version 1');
    doc1.commit();
    h.fetched.add('doc-v1');

    // First compaction succeeds (manifest #1)
    expect((await h.compactor.compactNow()).manifestNum).toBe(1);

    // Second compaction crashes right before writing manifest #2
    h.vault.createFile('v2.md', 'md', 'doc-v2');
    failManifestWrite = true;
    await expect(h.compactor.compactNow()).rejects.toThrow(/Simulated crash/);

    // Readers still load manifest #1 cleanly and see a consistent vault snapshot
    const merged = await loadMergedManifest({
      vaultId: h.vaultId,
      objectStore: backing,
      verifier: h.verifier,
      logger: h.logger,
    });
    expect(merged.has(VAULT_DOC_ID)).toBe(true);
    expect(merged.has('doc-v1')).toBe(true);
    expect(merged.has('doc-v2')).toBe(false);

    await h.noteStore.close();
  });

  it('enforces outbox-empty precondition for vault doc and individual notes', async () => {
    const h = createCompactorHarness();
    h.vault.createFile('pending.md', 'md', 'doc-pending');
    h.vault.createFile('clean.md', 'md', 'doc-clean');
    const docPending = await h.noteStore.get('doc-pending');
    docPending.getText('text').insert(0, 'pending text');
    docPending.commit();
    const docClean = await h.noteStore.get('doc-clean');
    docClean.getText('text').insert(0, 'clean text');
    docClean.commit();
    h.fetched.add('doc-pending');
    h.fetched.add('doc-clean');

    // Vault outbox pending -> skips entire compaction
    const vaultEntry = await h.outbox.append({ docId: VAULT_DOC_ID, bytes: new Uint8Array([1]) });
    const res1 = await h.compactor.compactNow();
    expect(res1.compacted).toBe(false);
    expect(res1.reason).toBe('vault-outbox-pending');

    // Clear vault outbox, leave doc-pending in outbox -> compacts vault + doc-clean only
    await h.outbox.remove([vaultEntry.id]);
    await h.outbox.append({ docId: 'doc-pending', bytes: new Uint8Array([2]) });

    const res2 = await h.compactor.compactNow();
    expect(res2.compacted).toBe(true);
    expect(res2.compactedDocIds).toEqual([VAULT_DOC_ID, 'doc-clean']);

    await h.noteStore.close();
  });

  it('retries manifest <n> on exists (412) and skips compaction when read-only', async () => {
    const backing = new InMemoryObjectStore();
    const h = createCompactorHarness({ objectStore: backing });
    h.vault.createFile('a.md', 'md', 'doc-a');

    // Pre-seed manifest #1 under this device's prefix while local meta thinks 0
    await backing.put(
      manifestKey(h.vaultId, h.identity.deviceId, 1),
      encodeManifestEnvelope({
        vaultId: h.vaultId,
        identity: h.identity,
        manifestNum: 1,
        manifest: {
          docs: {
            [VAULT_DOC_ID]: { snapshot: 'old', vv: {}, covered: {} },
          },
        },
        createdAt: 1,
      }),
    );

    const res = await h.compactor.compactNow();
    expect(res.compacted).toBe(true);
    expect(res.manifestNum).toBe(2);
    expect(await h.localStore.get<number>('meta', META_LAST_MANIFEST_NUM_KEY)).toBe(2);

    // Enter read-only mode -> compaction must be skipped
    h.verifier.enterReadOnly();
    const resRO = await h.compactor.compactNow();
    expect(resRO.compacted).toBe(false);
    expect(resRO.reason).toBe('read-only');

    await h.noteStore.close();
  });

  it('triggers on > 200 batches or once per day on Wi-Fi/desktop, and catches up fresh devices', async () => {
    const backing = new InMemoryObjectStore();
    const h = createCompactorHarness({ objectStore: backing, wifiOrDesktop: true });

    // No batches yet -> shouldCompact is false
    expect(await h.compactor.shouldCompact()).toBe(false);

    // Record 201 batches -> shouldCompact is true
    await h.compactor.recordBatches(COMPACTION_BATCH_THRESHOLD + 1);
    expect(await h.compactor.shouldCompact()).toBe(true);

    // Create note, upload via Uploader, then compact
    h.vault.subscribeLocalUpdates((bytes) => {
      void h.outbox.append({ docId: VAULT_DOC_ID, bytes });
    });
    h.vault.createFile('Docs/Guide.md', 'md', 'doc-guide');
    const uploader = new Uploader({
      vaultId: h.vaultId,
      identity: h.identity,
      vault: h.vault,
      outbox: h.outbox,
      objectStore: backing,
      localStore: h.localStore,
      platform: { isOnline: () => true, isWifiOrDesktop: () => true },
      clock: h.clock,
      logger: h.logger,
      status: h.status,
    });
    await uploader.flushNow();

    expect((await h.compactor.maybeCompact()).compacted).toBe(true);
    expect(await h.compactor.shouldCompact()).toBe(false);

    // Add a post-compaction tail batch (seq 2) creating a second file
    h.vault.createFile('Docs/Tail.md', 'md', 'doc-tail');
    await uploader.flushNow();
    expect(await backing.head(updateKey(h.vaultId, h.identity.deviceId, 2))).toBe(true);

    // After 24h + 1 batch, daily trigger fires
    await h.compactor.recordBatches(1);
    h.clock.advance(COMPACTION_INTERVAL_MS);
    expect(await h.compactor.shouldCompact()).toBe(true);

    // Fresh device catches up from manifest snapshot + tail batch #2
    const freshLocal = new InMemoryLocalStore();
    const freshIdentity = loadOrCreate(makeSecureStore(), makeRandom(99));
    const freshVault = new VaultModel(freshIdentity.mainPeer);
    const freshVerifier = new BatchVerifier({
      logger: h.logger,
      clock: h.clock,
      status: new BackupStatusObservable(),
    });

    const catchUp = await catchUpVault({
      vaultId: h.vaultId,
      myDeviceId: freshIdentity.deviceId,
      vault: freshVault,
      objectStore: backing,
      localStore: freshLocal,
      verifier: freshVerifier,
      logger: h.logger,
    });

    expect(catchUp.vaultSnapshotCount).toBe(1);
    expect(catchUp.tailBatchesImported).toBe(1);
    expect(freshVault.hasDocId('doc-guide')).toBe(true);
    expect(freshVault.hasDocId('doc-tail')).toBe(true);

    await h.noteStore.close();
  });

  it('bypasses 200-batch / 24h thresholds and metered gate when force: true, while respecting read-only, offline, and outbox-empty preconditions', async () => {
    const backing = new InMemoryObjectStore();
    let online = true;
    const h = createCompactorHarness({ objectStore: backing, wifiOrDesktop: false, online: true });
    // Override platform via a custom compactor with toggleable online state
    const platform: PlatformEnv = {
      isOnline: () => online,
      isWifiOrDesktop: () => false,
    };
    const compactor = new Compactor({
      vaultId: h.vaultId,
      identity: h.identity,
      vault: h.vault,
      noteStore: h.noteStore,
      outbox: h.outbox,
      objectStore: backing,
      localStore: h.localStore,
      platform,
      clock: h.clock,
      logger: h.logger,
      verifier: h.verifier,
      getFetchedDocs: () => h.fetched,
    });

    h.vault.createFile('Manual.md', 'md', 'doc-manual');
    const doc = await h.noteStore.get('doc-manual');
    doc.getText('text').insert(0, 'Manual compaction content');
    doc.commit();
    h.fetched.add('doc-manual');

    // 0 batches, 0ms elapsed, metered network -> non-forced skips
    const nonForced = await compactor.compact({ force: false });
    expect(nonForced.compacted).toBe(false);
    expect(nonForced.reason).toBe('threshold-not-met');

    // Offline -> forced skips with 'offline'
    online = false;
    const offlineRes = await compactor.compact({ force: true });
    expect(offlineRes.compacted).toBe(false);
    expect(offlineRes.reason).toBe('offline');
    online = true;

    // Vault outbox pending -> forced still skips with 'vault-outbox-pending'
    const pendingVault = await h.outbox.append({
      docId: VAULT_DOC_ID,
      bytes: new Uint8Array([9]),
    });
    const pendingRes = await compactor.compact({ force: true });
    expect(pendingRes.compacted).toBe(false);
    expect(pendingRes.reason).toBe('vault-outbox-pending');
    await h.outbox.remove([pendingVault.id]);

    // Forced compaction succeeds immediately even with 0 batches, < 24h, and metered network
    const forced1 = await compactor.compact({ force: true });
    expect(forced1.compacted).toBe(true);
    expect(forced1.manifestNum).toBe(1);
    expect(forced1.compactedDocIds).toEqual([VAULT_DOC_ID, 'doc-manual']);
    expect((await backing.list(`${h.vaultId}/mirror/`)).entries).toEqual([]);

    // Immediately forcing again (< 24h, 0 new batches) still succeeds
    const forced2 = await compactor.compact({ force: true });
    expect(forced2.compacted).toBe(true);
    expect(forced2.manifestNum).toBe(2);

    // Read-only mode -> forced compaction skips with 'read-only'
    h.verifier.enterReadOnly();
    const roRes = await compactor.compact({ force: true });
    expect(roRes.compacted).toBe(false);
    expect(roRes.reason).toBe('read-only');

    await h.noteStore.close();
  });

  it('flushes pending outbox and forces compaction via SyncCore.compactNow()', async () => {
    const vaultId = 'corecompact00001';
    const clock = makeClock();
    const objectStore = new InMemoryObjectStore({ now: () => clock.now() });
    const localStore = new InMemoryLocalStore();
    const disk = new MemoryDisk(clock);
    const editor: EditorPort = {
      ignoreNext: () => undefined,
      isEditorOpen: () => true,
    };
    let online = true;
    const platform: PlatformEnv = {
      isOnline: () => online,
      isWifiOrDesktop: () => true,
    };

    const core = createSyncCore({
      vaultId,
      ports: {
        objectStore,
        localStore,
        disk,
        secureStore: makeSecureStore(),
        platform,
        editor,
        clock,
        random: makeRandom(42),
        logger: makeLogger(),
      },
    });

    await core.start();

    // Write a note to disk and notify SyncCore without calling flushNow() first
    const encoder = new TextEncoder();
    await disk.write('Notes/Hello.md', encoder.encode('# Hello\nFrom manual compact!'));
    await core.onDiskChange('Notes/Hello.md');

    // Outbox has pending local changes and < 200 batches
    expect(await core.outbox.count()).toBeGreaterThan(0);

    // Offline -> compactNow skips cleanly without flushing or compacting
    online = false;
    const offlineRes = await core.compactNow();
    expect(offlineRes.compacted).toBe(false);
    expect(offlineRes.reason).toBe('offline');
    expect(await core.outbox.count()).toBeGreaterThan(0);

    online = true;
    const res = await core.compactNow();
    expect(res.compacted).toBe(true);
    expect(res.manifestNum).toBe(1);
    expect(res.compactedDocIds).toContain(VAULT_DOC_ID);
    expect(res.compactedDocIds.length).toBe(2);
    expect(await core.outbox.count()).toBe(0);

    const manifestObj = await objectStore.get(manifestKey(vaultId, core.deviceId, 1));
    expect(manifestObj).not.toBeNull();
    expect((await objectStore.list(`${vaultId}/mirror/`)).entries).toEqual([]);

    await core.stop();
  });

  it('skips compaction with upload-failed when SyncCore.compactNow() fails to flush pending outbox', async () => {
    const vaultId = 'corecompactfail1';
    const clock = makeClock();
    const backing = new InMemoryObjectStore({ now: () => clock.now() });
    let failUpdatesPut = false;

    const flakyStore: ObjectStore = {
      put: async (k, b, o) => {
        if (failUpdatesPut && k.includes('/updates/')) {
          throw new ObjectStoreError('put', 503, 'Simulated bucket 503 during flush');
        }
        return backing.put(k, b, o);
      },
      get: (k) => backing.get(k),
      list: (prefix, opts) => backing.list(prefix, opts),
      head: (k) => backing.head(k),
      delete: (ks) => backing.delete(ks),
      getBucketMetadata: () => backing.getBucketMetadata(),
    };

    const localStore = new InMemoryLocalStore();
    const disk = new MemoryDisk(clock);
    const editor: EditorPort = {
      ignoreNext: () => undefined,
      isEditorOpen: () => true,
    };
    const core = createSyncCore({
      vaultId,
      ports: {
        objectStore: flakyStore,
        localStore,
        disk,
        secureStore: makeSecureStore(),
        platform: { isOnline: () => true, isWifiOrDesktop: () => true },
        editor,
        clock,
        random: makeRandom(77),
        logger: makeLogger(),
      },
    });

    await core.start();
    const encoder = new TextEncoder();

    // Create and flush initial note so VAULT_DOC_ID is clean
    await disk.write('Notes/Doc.md', encoder.encode('v1'));
    await core.onDiskChange('Notes/Doc.md');
    await core.flushNow();
    expect(await core.outbox.count()).toBe(0);

    // Edit existing note -> only note doc (not VAULT_DOC_ID) is in outbox
    await disk.write('Notes/Doc.md', encoder.encode('v2-unflushed'));
    await core.onDiskChange('Notes/Doc.md');
    expect(await core.outbox.hasPending(VAULT_DOC_ID)).toBe(false);
    expect(await core.outbox.count()).toBeGreaterThan(0);

    // Simulate 503 during uploader's put; compactNow must NOT write a stale manifest
    failUpdatesPut = true;
    const failedRes = await core.compactNow();
    expect(failedRes.compacted).toBe(false);
    expect(failedRes.reason).toBe('upload-failed');
    expect(await backing.get(manifestKey(vaultId, core.deviceId, 1))).toBeNull();

    // Once bucket recovers, compactNow flushes and compacts v2 cleanly
    failUpdatesPut = false;
    const okRes = await core.compactNow();
    expect(okRes.compacted).toBe(true);
    expect(okRes.manifestNum).toBe(1);
    expect(await backing.get(manifestKey(vaultId, core.deviceId, 1))).not.toBeNull();

    await core.stop();
  });

  it('skips SyncCore.compactNow() when vault is not configured or SyncCore is read-only', async () => {
    const clock = makeClock();
    const editor: EditorPort = {
      ignoreNext: () => undefined,
      isEditorOpen: () => true,
    };

    // Unconfigured vaultId
    const unconfigured = createSyncCore({
      vaultId: '',
      ports: {
        objectStore: new InMemoryObjectStore({ now: () => clock.now() }),
        localStore: new InMemoryLocalStore(),
        disk: new MemoryDisk(clock),
        secureStore: makeSecureStore(),
        platform: { isOnline: () => true, isWifiOrDesktop: () => true },
        editor,
        clock,
        random: makeRandom(11),
        logger: makeLogger(),
      },
    });
    const unconfRes = await unconfigured.compactNow();
    expect(unconfRes.compacted).toBe(false);
    expect(unconfRes.reason).toBe('vault-not-configured');

    // Read-only SyncCore triggered by a remote batch with future minReaderVersion
    const vaultId = 'corereadonly0001';
    const objectStore = new InMemoryObjectStore({ now: () => clock.now() });
    const remoteIdentity = loadOrCreate(makeSecureStore(), makeRandom(88));
    const futureBatch = encodeEnvelope(
      {
        kind: 'batch',
        formatVersion: FORMAT_VERSION + 10,
        minReaderVersion: FORMAT_VERSION + 10,
        pluginVersion: '9.9.9',
        loroVersion: '9.9.9',
        encryption: 'data-key',
        epoch: 1,
        vaultId,
        deviceId: remoteIdentity.deviceId,
        publicKey: remoteIdentity.publicKey,
        seq: 1,
        createdAt: clock.now(),
        parts: [],
      },
      new Uint8Array(0),
      (bytes) => remoteIdentity.sign(bytes),
    );
    await objectStore.put(updateKey(vaultId, remoteIdentity.deviceId, 1), futureBatch);

    const core = createSyncCore({
      vaultId,
      ports: {
        objectStore,
        localStore: new InMemoryLocalStore(),
        disk: new MemoryDisk(clock),
        secureStore: makeSecureStore(),
        platform: { isOnline: () => true, isWifiOrDesktop: () => true },
        editor,
        clock,
        random: makeRandom(12),
        logger: makeLogger(),
      },
    });
    await core.start();

    const roRes = await core.compactNow();
    expect(roRes.compacted).toBe(false);
    expect(roRes.reason).toBe('read-only');
    expect(await objectStore.get(manifestKey(vaultId, core.deviceId, 1))).toBeNull();

    await core.stop();
  });

  it('waits for an in-flight background maybeCompact() and then runs a fresh forced pass', async () => {
    const backing = new InMemoryObjectStore();
    let releaseFirstList!: () => void;
    let firstListBlocked = false;
    let listCalls = 0;

    const gatedStore: ObjectStore = {
      put: (k, b, o) => backing.put(k, b, o),
      get: (k) => backing.get(k),
      list: async (prefix, opts) => {
        listCalls += 1;
        if (listCalls === 1 && prefix.includes('/snapshots/manifest/')) {
          firstListBlocked = true;
          await new Promise<void>((resolve) => {
            releaseFirstList = resolve;
          });
        }
        return backing.list(prefix, opts);
      },
      head: (k) => backing.head(k),
      delete: (ks) => backing.delete(ks),
      getBucketMetadata: () => backing.getBucketMetadata(),
    };

    const h = createCompactorHarness({ objectStore: gatedStore });
    h.vault.createFile('First.md', 'md', 'doc-first');
    const docFirst = await h.noteStore.get('doc-first');
    docFirst.getText('text').insert(0, 'first');
    docFirst.commit();
    h.fetched.add('doc-first');
    await h.compactor.recordBatches(COMPACTION_BATCH_THRESHOLD + 1);

    // Start background maybeCompact(); it pauses inside loadMergedManifest()
    const bgPromise = h.compactor.maybeCompact();
    while (!firstListBlocked) {
      await new Promise((r) => setTimeout(r, 1));
    }

    // Add a second note while background compaction is in flight, then trigger forced compact
    h.vault.createFile('Second.md', 'md', 'doc-second');
    const docSecond = await h.noteStore.get('doc-second');
    docSecond.getText('text').insert(0, 'second');
    docSecond.commit();
    h.fetched.add('doc-second');

    const forcedPromise = h.compactor.compact({ force: true });

    // Release the background pass
    releaseFirstList();

    const [bgRes, forcedRes] = await Promise.all([bgPromise, forcedPromise]);
    expect(bgRes.compacted).toBe(true);
    expect(bgRes.manifestNum).toBe(1);
    expect(forcedRes.compacted).toBe(true);
    expect(forcedRes.manifestNum).toBe(2);
    expect(forcedRes.compactedDocIds).toContain('doc-second');
    expect(await backing.get(manifestKey(h.vaultId, h.identity.deviceId, 2))).not.toBeNull();

    await h.noteStore.close();
  });

  it('halts in-flight and future compactions once stop() is called', async () => {
    const backing = new InMemoryObjectStore();
    const origList = backing.list.bind(backing);
    const h = createCompactorHarness({ objectStore: backing });
    backing.list = async (p, o) => {
      if (p.includes('/snapshots/manifest/')) h.compactor.stop();
      return origList(p, o);
    };
    h.vault.createFile('Stop.md', 'md', 'doc-stop');
    await h.compactor.recordBatches(COMPACTION_BATCH_THRESHOLD + 1);
    const stopped = { compacted: false, reason: 'stopped', compactedDocIds: [] };
    expect(await h.compactor.compactNow()).toEqual(stopped);
    expect(await h.compactor.shouldCompact()).toBe(false);
    expect(await h.compactor.maybeCompact()).toEqual(stopped);
    expect(await h.compactor.compactNow()).toEqual(stopped);
    expect(await backing.get(manifestKey(h.vaultId, h.identity.deviceId, 1))).toBeNull();
    await h.noteStore.close();
  });

  function mkMemberState(owner: ReturnType<typeof loadOrCreate>, remote: ReturnType<typeof loadOrCreate>): MemberState {
    const devs = [owner, remote];
    return {
      genesisHash: 'g0', persons: new Map([['p1', { personId: 'p1', displayName: 'Alice', role: 'owner' }]]),
      knownDevices: new Map(devs.map((d, i) => [d.deviceId, { deviceId: d.deviceId, publicKey: d.publicKey, deviceName: `D${i}`, personId: 'p1' }])),
      activeDevices: new Set(devs.map((d) => d.deviceId)), owners: new Set([owner.deviceId]), removed: {},
      epoch: { n: 2, recipients: devs.map((d) => d.deviceId), entryHash: 'e2' },
    };
  }

  it('encrypts snapshots and manifests with wire-header AAD, reads contiguousAcceptedSeq, and refreshes keyRing once on no-key', async () => {
    const backing = new InMemoryObjectStore(), h = createCompactorHarness({ objectStore: backing });
    const remote = loadOrCreate(makeSecureStore(), makeRandom(33));
    const sec1 = new Uint8Array(32).fill(0x11), sec2 = new Uint8Array(32).fill(0x22);
    const ring1: KeyRing = { vaultId: h.vaultId, secrets: [{ epoch: 1, secret: sec1 }] };
    const ring12: KeyRing = { vaultId: h.vaultId, secrets: [{ epoch: 1, secret: sec1 }, { epoch: 2, secret: sec2 }] };
    const baseOpts = {
      vaultId: h.vaultId, identity: h.identity, vault: h.vault, noteStore: h.noteStore, outbox: h.outbox,
      objectStore: backing, localStore: h.localStore, platform: { isOnline: () => true, isWifiOrDesktop: () => true },
      clock: h.clock, logger: h.logger, verifier: h.verifier, getFetchedDocs: () => h.fetched,
    };
    expect(await new Compactor({ ...baseOpts, getKeyRing: () => null }).compactNow()).toEqual({ compacted: false, reason: 'no-key', compactedDocIds: [] });
    await h.localStore.put('meta', 'contiguousAcceptedSeq', { [remote.deviceId]: 4 });
    h.vault.createFile('SecretTitle.md', 'md', 'doc-sec');
    const doc = await h.noteStore.get('doc-sec'); doc.getText('text').insert(0, 'TopSecretCompactedBody'); doc.commit(); h.fetched.add('doc-sec');

    const encCompactor = new Compactor({ ...baseOpts, random: makeRandom(55), getKeyRing: () => ring12, getCurrentEpoch: () => 2, getMemberState: () => mkMemberState(h.identity, remote) });
    expect((await encCompactor.compactNow()).compacted).toBe(true);
    expect(() => backing.plaintextScan(['TopSecretCompactedBody', 'SecretTitle.md'])).not.toThrow();

    let refreshCalls = 0;
    const merged = await loadMergedManifest({
      vaultId: h.vaultId, objectStore: backing, verifier: h.verifier, logger: h.logger,
      getKeyRing: () => ring1, refreshKeyRing: async () => { refreshCalls += 1; return ring12; },
    });
    expect([refreshCalls, merged.get('doc-sec')?.covered[remote.deviceId]]).toEqual([1, 4]);
    const rawSnap = decodeEnvelope((await backing.get(snapshotKey(h.vaultId, 'doc-sec', merged.get('doc-sec')!.entries[0].snapshot)))!);
    expect(openPayload(ring12, 2, rawSnap.payload, rawSnap.headerBytes).ok).toBe(true);
    await h.noteStore.close();
  });

  it('catches up encrypted vault snapshot and R2-verified tail batches using knownDevices and contiguousAcceptedSeq', async () => {
    const backing = new InMemoryObjectStore(), h = createCompactorHarness({ objectStore: backing });
    const freshId = loadOrCreate(makeSecureStore(), makeRandom(44)), rogueId = loadOrCreate(makeSecureStore(), makeRandom(45));
    const sec1 = new Uint8Array(32).fill(0x31), sec2 = new Uint8Array(32).fill(0x32), key2 = dataKey(h.vaultId, 2, sec2);
    const ring1: KeyRing = { vaultId: h.vaultId, secrets: [{ epoch: 1, secret: sec1 }] };
    const ring12: KeyRing = { vaultId: h.vaultId, secrets: [{ epoch: 1, secret: sec1 }, { epoch: 2, secret: sec2 }] };
    const state = mkMemberState(h.identity, freshId), platform = { isOnline: () => true, isWifiOrDesktop: () => true };

    h.vault.subscribeLocalUpdates((bytes) => { void h.outbox.append({ docId: VAULT_DOC_ID, bytes }); });
    const uploader = new Uploader({
      vaultId: h.vaultId, identity: h.identity, vault: h.vault, outbox: h.outbox, objectStore: backing, localStore: h.localStore,
      platform, clock: h.clock, logger: h.logger, status: h.status, random: makeRandom(60), getKeyRing: () => ring12, getCurrentEpoch: () => 2,
    });
    h.vault.createFile('Base.md', 'md', 'doc-base'); await uploader.flushNow();
    const encCompactor = new Compactor({
      vaultId: h.vaultId, identity: h.identity, vault: h.vault, noteStore: h.noteStore, outbox: h.outbox, objectStore: backing,
      localStore: h.localStore, platform, clock: h.clock, logger: h.logger, verifier: h.verifier, getFetchedDocs: () => h.fetched,
      random: makeRandom(61), getKeyRing: () => ring12, getCurrentEpoch: () => 2, getMemberState: () => state,
    });
    expect((await encCompactor.compactNow()).compacted).toBe(true);
    h.vault.createFile('Tail.md', 'md', 'doc-tail'); await uploader.flushNow();

    const spoofVault = new VaultModel(rogueId.mainPeer); spoofVault.createFile('Spoof.md', 'md', 'doc-spoof');
    const spoofBytes = spoofVault.export('update');
    const spoofEnv = encodeEnvelope(
      {
        kind: 'batch', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion: '0.2.0', loroVersion: '1.21.1',
        encryption: 'data-key', epoch: 2, vaultId: h.vaultId, deviceId: h.identity.deviceId, publicKey: h.identity.publicKey,
        seq: 3, createdAt: 2000, parts: [{ docId: VAULT_DOC_ID, offset: 0, length: spoofBytes.length }],
      },
      (raw) => sealPayload(key2, spoofBytes, raw, makeRandom(62)), (b) => h.identity.sign(b),
    );
    await backing.put(updateKey(h.vaultId, h.identity.deviceId, 3), spoofEnv);
    await backing.put(updateKey(h.vaultId, rogueId.deviceId, 1), spoofEnv);

    const freshLocal = new InMemoryLocalStore(), freshVault = new VaultModel(freshId.mainPeer);
    let refreshCalls = 0;
    const catchUp = await catchUpVault({
      vaultId: h.vaultId, myDeviceId: freshId.deviceId, vault: freshVault, objectStore: backing, localStore: freshLocal,
      verifier: new BatchVerifier({ logger: h.logger, clock: h.clock, status: new BackupStatusObservable() }), logger: h.logger,
      getKeyRing: () => ring1, refreshKeyRing: async () => { refreshCalls += 1; return ring12; }, getMemberState: () => state, getAdoptedCutoffs: () => ({}),
    });
    expect([refreshCalls, catchUp.vaultSnapshotCount, catchUp.tailBatchesImported]).toEqual([1, 1, 1]);
    expect([freshVault.hasDocId('doc-base'), freshVault.hasDocId('doc-tail'), freshVault.hasDocId('doc-spoof')]).toEqual([true, true, false]);
    expect(await freshLocal.get<Record<string, number>>('meta', 'contiguousAcceptedSeq')).toEqual({ [h.identity.deviceId]: 2 });
    expect(await freshLocal.get('meta', POLLER_DEVICES_META_KEY)).toBeUndefined();
    await h.noteStore.close();
  });
});
