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
import { loadOrCreate } from '../../src/core/sync/device-identity';
import { BackupStatusObservable } from '../../src/core/sync/diagnostics';
import {
  VAULT_DOC_ID,
  blobKey,
  decodeEnvelope,
  encodeEnvelope,
  updateKey,
  verifyEnvelope,
} from '../../src/core/sync/envelope';
import { Outbox } from '../../src/core/sync/outbox';
import {
  IDLE_UPLOAD_DELAY_MS,
  MAX_UPLOAD_DELAY_MS,
  META_CONDITIONAL_PUT_KEY,
  META_LAST_SEQ_KEY,
  Uploader,
} from '../../src/core/sync/uploader';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';

interface ScheduledTimer {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

class FakeClock implements Clock {
  private current = 100_000;
  private nextId = 1;
  private timers: ScheduledTimer[] = [];

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const timer: ScheduledTimer = {
      id: this.nextId++,
      at: this.current + ms,
      fn,
      cleared: false,
    };
    this.timers.push(timer);
    return timer.id;
  }

  clearTimeout(handle: unknown): void {
    const t = this.timers.find((x) => x.id === handle);
    if (t) t.cleared = true;
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    for (;;) {
      const next = this.timers
        .filter((t) => !t.cleared && t.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) {
        break;
      }
      this.current = next.at;
      next.cleared = true;
      next.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.current = target;
  }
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

function makePlatform(online = true): PlatformEnv {
  return {
    isOnline: () => online,
    isWifiOrDesktop: () => true,
  };
}

function createHarness(opts?: {
  objectStore?: ObjectStore;
  localStore?: InMemoryLocalStore;
  secureStore?: SecureStore;
  online?: boolean;
  seed?: number;
}) {
  const vaultId = 'testvault001';
  const clock = new FakeClock();
  const localStore = opts?.localStore ?? new InMemoryLocalStore();
  const objectStore = opts?.objectStore ?? new InMemoryObjectStore({ now: () => clock.now() });
  const secureStore = opts?.secureStore ?? makeSecureStore();
  const identity = loadOrCreate(secureStore, makeRandom(opts?.seed ?? 42));
  const vault = new VaultModel(identity.mainPeer);
  const outbox = new Outbox(localStore, clock);
  const status = new BackupStatusObservable();

  vault.subscribeLocalUpdates((bytes) => {
    void outbox.append({ docId: VAULT_DOC_ID, bytes });
  });

  const uploader = new Uploader({
    vaultId,
    identity,
    vault,
    outbox,
    objectStore,
    localStore,
    platform: makePlatform(opts?.online ?? true),
    clock,
    logger: makeLogger(),
    status,
  });

  return { vaultId, clock, localStore, objectStore, secureStore, identity, vault, outbox, status, uploader };
}

describe('Uploader', () => {
  it('follows 10 s idle cadence and 60 s max cadence during continuous typing', async () => {
    const h = createHarness();

    await h.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([1, 2, 3]) });
    h.uploader.notifyLocalChange();

    // Advance 9 s: should not have uploaded yet
    await h.clock.advance(IDLE_UPLOAD_DELAY_MS - 1000);
    expect(await h.outbox.count()).toBe(1);

    // Advance 1 more second (total 10 s idle): triggers upload
    await h.clock.advance(1000);
    await new Promise((r) => setTimeout(r, 10));
    expect(await h.outbox.count()).toBe(0);
    expect(h.status.get().lastConfirmedUploadAt).not.toBeNull();

    // Continuous typing every 5 s resets idle timer but max timer fires at 60 s
    for (let t = 0; t < MAX_UPLOAD_DELAY_MS; t += 5000) {
      await h.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([t & 0xff]) });
      h.uploader.notifyLocalChange();
      await h.clock.advance(5000);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(await h.outbox.count()).toBe(0);
  });

  it('coalesces vault.incrementLastEdit once per modified doc into the same batch', async () => {
    const h = createHarness();
    h.vault.createFile('a.md', 'md', 'doc-a');
    await h.outbox.drain();

    // Multiple edits to doc-a before flush
    await h.outbox.append({ docId: 'doc-a', bytes: new Uint8Array([10, 11]) });
    await h.outbox.append({ docId: 'doc-a', bytes: new Uint8Array([12, 13]) });
    await h.outbox.append({ docId: 'doc-a', bytes: new Uint8Array([14, 15]) });

    const res = await h.uploader.flushNow();
    expect(res.uploaded).toBe(true);
    expect(res.seq).toBe(1);

    // lastEdit for doc-a must have been incremented exactly once for this batch
    const reg = h.vault.getRegistryEntry('doc-a');
    expect(reg?.lastEdit[h.identity.deviceId]).toBe(1);

    // And the vault-doc update must be packed inside the same batch #1
    const raw = await h.objectStore.get(updateKey(h.vaultId, h.identity.deviceId, 1));
    expect(raw).not.toBeNull();
    const decoded = decodeEnvelope(raw!);
    expect(verifyEnvelope(decoded)).toBe('ok');
    const docIds = new Set((decoded.header.parts ?? []).map((p) => p.docId));
    expect(docIds.has('doc-a')).toBe(true);
    expect(docIds.has(VAULT_DOC_ID)).toBe(true);
    // Outbox must be completely empty after the single batch
    expect(await h.outbox.count()).toBe(0);
  });

  it('recovers nextSeq from startup prefix listing when local state was cleared', async () => {
    const store = new InMemoryObjectStore();
    const secureStore = makeSecureStore();

    // First session uploads seq 1 and 2
    const h1 = createHarness({ objectStore: store, secureStore });
    await h1.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([1]) });
    expect((await h1.uploader.flushNow()).seq).toBe(1);
    await h1.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([2]) });
    expect((await h1.uploader.flushNow()).seq).toBe(2);

    // Simulate cleared IndexedDB (brand-new InMemoryLocalStore) with same device key
    const h2 = createHarness({
      objectStore: store,
      localStore: new InMemoryLocalStore(),
      secureStore,
    });
    await h2.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([3]) });
    const res = await h2.uploader.flushNow();

    expect(res.uploaded).toBe(true);
    expect(res.seq).toBe(3);
    expect(await h2.localStore.get<number>('meta', META_LAST_SEQ_KEY)).toBe(3);
  });

  it('falls back lazily to HEAD + PUT on 501/400 rejecting If-None-Match and caches conditionalPut=false', async () => {
    const backing = new InMemoryObjectStore();
    let conditionalPutCalls = 0;
    let plainPutCalls = 0;
    let headCalls = 0;

    const wrappedStore: ObjectStore = {
      async put(key, body, opts) {
        if (opts?.ifNoneMatch) {
          conditionalPutCalls += 1;
          throw new ObjectStoreError('put', 501, 'If-None-Match not implemented');
        }
        plainPutCalls += 1;
        return backing.put(key, body);
      },
      get: (k) => backing.get(k),
      list: (p, o) => backing.list(p, o),
      async head(k) {
        headCalls += 1;
        return backing.head(k);
      },
      delete: (ks) => backing.delete(ks),
      getBucketMetadata: () => backing.getBucketMetadata(),
    };

    const h = createHarness({ objectStore: wrappedStore });
    await h.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([1, 2]) });
    const res1 = await h.uploader.flushNow();

    expect(res1.uploaded).toBe(true);
    expect(res1.seq).toBe(1);
    expect(conditionalPutCalls).toBe(1);
    expect(headCalls).toBe(1);
    expect(plainPutCalls).toBe(1);
    expect(await h.localStore.get<boolean>('meta', META_CONDITIONAL_PUT_KEY)).toBe(false);

    // Second upload should skip If-None-Match completely and go straight to HEAD + PUT
    await h.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([3, 4]) });
    const res2 = await h.uploader.flushNow();
    expect(res2.uploaded).toBe(true);
    expect(res2.seq).toBe(2);
    expect(conditionalPutCalls).toBe(1);
    expect(headCalls).toBe(2);
    expect(plainPutCalls).toBe(2);
  });

  it('relists own prefix and retries on 412 / exists', async () => {
    const store = new InMemoryObjectStore();
    const h = createHarness({ objectStore: store });

    // Pre-seed seq 1 and seq 2 under this device's prefix after seq init would see 0
    await h.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([1]) });
    expect((await h.uploader.flushNow()).seq).toBe(1);

    // External collision writes seq 2 and seq 3 directly into the bucket
    const dummyWire = encodeEnvelope(
      {
        kind: 'batch',
        formatVersion: 1,
        minReaderVersion: 1,
        pluginVersion: '0.2.0',
        loroVersion: '1.21.1',
        encryption: 'data-key',
        epoch: 1,
        vaultId: h.vaultId,
        deviceId: h.identity.deviceId,
        publicKey: h.identity.publicKey,
        seq: 2,
        createdAt: 1,
        parts: [],
      },
      new Uint8Array(0),
      (b) => h.identity.sign(b),
    );
    await store.put(updateKey(h.vaultId, h.identity.deviceId, 2), dummyWire);
    await store.put(updateKey(h.vaultId, h.identity.deviceId, 3), dummyWire);

    await h.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([9]) });
    const res = await h.uploader.flushNow();

    expect(res.uploaded).toBe(true);
    expect(res.seq).toBe(4);
    expect(await h.outbox.count()).toBe(0);
  });

  it('keeps outbox entries when PUT fails and removes them only after confirmed PUT', async () => {
    const store = new InMemoryObjectStore();
    const h = createHarness({ objectStore: store });

    await h.outbox.append({ docId: 'doc-1', bytes: new Uint8Array([5, 6, 7]) });
    store.failNext('put', 1, 503);

    const failed = await h.uploader.flushNow();
    expect(failed.uploaded).toBe(false);
    expect(await h.outbox.count()).toBe(1);
    expect(h.status.get().lastError).toMatch(/503/);
    expect(h.status.get().pending).toBe(1);

    const succeeded = await h.uploader.flushNow();
    expect(succeeded.uploaded).toBe(true);
    expect(await h.outbox.count()).toBe(0);
    expect(h.status.get().lastError).toBeNull();
    expect(h.status.get().pending).toBe(0);
  });

  it('uploads staged binary blobs create-only before batch and skips existing blobs', async () => {
    const store = new InMemoryObjectStore();
    const h = createHarness({ objectStore: store });

    const blobBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const hash = 'deadbeef'.repeat(8);

    await h.outbox.append({
      docId: VAULT_DOC_ID,
      bytes: new Uint8Array([1]),
      blobHash: hash,
      blobBytes,
    });

    const res1 = await h.uploader.flushNow();
    expect(res1.uploaded).toBe(true);
    expect(res1.blobCount).toBe(1);
    expect(await store.get(blobKey(h.vaultId, hash))).toEqual(blobBytes);

    // Second staging of same blob hash skips upload via head()
    await h.outbox.append({
      docId: VAULT_DOC_ID,
      bytes: new Uint8Array([2]),
      blobHash: hash,
      blobBytes,
    });
    const res2 = await h.uploader.flushNow();
    expect(res2.uploaded).toBe(true);
    expect(res2.blobCount).toBe(0);
  });
});
