import { NoteStore } from '../../src/core/model/note-store';
import { VaultModel } from '../../src/core/model/vault-model';
import {
  Clock,
  Logger,
  ObjectStore,
  ObjectStoreError,
  PlatformEnv,
  Random,
  SecureStore,
} from '../../src/core/ports';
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
  VAULT_DOC_ID,
  manifestKey,
  mirrorKey,
  updateKey,
} from '../../src/core/sync/envelope';
import { Outbox } from '../../src/core/sync/outbox';
import { Uploader } from '../../src/core/sync/uploader';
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
  const identity = loadOrCreate(makeSecureStore(), vaultId, makeRandom(opts?.seed ?? 7));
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

    const spyStore: ObjectStore = {
      async put(key, body, opts) {
        putOrder.push(key);
        return backing.put(key, body, opts);
      },
      get: (k) => backing.get(k),
      list: (p, o) => backing.list(p, o),
      head: (k) => backing.head(k),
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
    expect(res.mirrorWrittenPaths).toEqual(['NoteA.md']);

    // Verify order: doc snapshots FIRST, manifest NEXT, mirror AFTER manifest
    const vaultSnapIdx = putOrder.findIndex((k) => k.includes('/snapshots/docs/vault/'));
    const docASnapIdx = putOrder.findIndex((k) => k.includes('/snapshots/docs/doc-a/'));
    const manifestIdx = putOrder.findIndex((k) => k.includes('/snapshots/manifest/'));
    const mirrorIdx = putOrder.findIndex((k) => k === mirrorKey(h.vaultId, 'NoteA.md'));
    const mirrorIndexIdx = putOrder.findIndex((k) => k === mirrorKey(h.vaultId, '_index.json'));

    expect(vaultSnapIdx).toBeGreaterThanOrEqual(0);
    expect(docASnapIdx).toBeGreaterThan(vaultSnapIdx);
    expect(manifestIdx).toBeGreaterThan(docASnapIdx);
    expect(mirrorIdx).toBeGreaterThan(manifestIdx);
    expect(mirrorIndexIdx).toBeGreaterThan(mirrorIdx);

    // ObjectStore has no delete method
    expect('delete' in spyStore).toBe(false);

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
    const freshIdentity = loadOrCreate(makeSecureStore(), h.vaultId, makeRandom(99));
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
});
