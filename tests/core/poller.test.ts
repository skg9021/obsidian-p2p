import { LoroDoc } from 'loro-crdt';
import { KeyRing, cacheKeyRing, createEpoch, dataKey, sealPayload } from '../../src/core/members/crypto';
import { MemberLogStore } from '../../src/core/members/log';
import { createMemberService } from '../../src/core/members/service';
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
import { loadOrCreate } from '../../src/core/sync/device-identity';
import { BackupStatusObservable, SyncHaltedReason, SyncWarning } from '../../src/core/sync/diagnostics';
import {
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  encodeEnvelope,
  updateKey,
} from '../../src/core/sync/envelope';
import {
  DEFAULT_POLL_INTERVAL_SECONDS,
  DEVICE_DISCOVERY_INTERVAL_MS,
  DOC_BATCHES_META_KEY,
  DocBatchesIndex,
  JOIN_REQUESTS_REFRESH_INTERVAL_MS,
  META_ADOPTED_CUTOFFS_KEY,
  META_CONTIGUOUS_ACCEPTED_SEQ_KEY,
  META_MISSING_SEQS_KEY,
  Poller,
  PollerOptions,
  RESTORE_HIDDEN_FILE_HELP_PATH,
  pollerCursorMetaKey,
} from '../../src/core/sync/poller';
import { Quarantine } from '../../src/core/sync/quarantine';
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

describe('Poller', () => {
  it('advances startAfter cursors, skips own prefix, indexes docBatches, and drops unfetched payloads', async () => {
    const vaultId = 'vault-poller-1';
    const clock = makeClock();
    const store = new InMemoryObjectStore({ now: () => clock.now() });
    const localStore = new InMemoryLocalStore();

    const myIdentity = loadOrCreate(makeSecureStore(), makeRandom(1));
    const remoteIdentity = loadOrCreate(makeSecureStore(), makeRandom(2));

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

    const myIdentity = loadOrCreate(makeSecureStore(), makeRandom(10));
    const devA = loadOrCreate(makeSecureStore(), makeRandom(11));
    const devB = loadOrCreate(makeSecureStore(), makeRandom(12));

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

    const myIdentity = loadOrCreate(makeSecureStore(), makeRandom(20));
    const remoteIdentity = loadOrCreate(makeSecureStore(), makeRandom(21));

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

function makeEncBatch(o: {
  vaultId: string; id: ReturnType<typeof loadOrCreate>; ring: KeyRing; seq: number; epoch?: number;
  parts: Array<{ docId: string; bytes: Uint8Array }>; memberHeads?: string[]; adopts?: Record<string, number>;
}): Uint8Array {
  const epoch = o.epoch ?? 1, key = dataKey(o.vaultId, epoch, o.ring.secrets.find((s) => s.epoch === epoch)!.secret);
  const plaintext = new Uint8Array(o.parts.reduce((a, p) => a + p.bytes.length, 0));
  let off = 0;
  const parts = o.parts.map((p) => { plaintext.set(p.bytes, off); const r = { docId: p.docId, offset: off, length: p.bytes.length }; off += p.bytes.length; return r; });
  return encodeEnvelope(
    { kind: 'batch', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion: '0.2.0', loroVersion: '1.21.1', encryption: 'data-key', epoch, vaultId: o.vaultId, deviceId: o.id.deviceId, publicKey: o.id.publicKey, seq: o.seq, createdAt: 1000 + o.seq, parts, ...(o.memberHeads ? { memberHeads: o.memberHeads } : {}), ...(o.adopts ? { adopts: o.adopts } : {}) },
    (raw) => sealPayload(key, plaintext, raw, makeRandom(epoch * 100 + o.seq)), (b) => o.id.sign(b),
  );
}
const wrapList = (s: ObjectStore, list: ObjectStore['list']): ObjectStore => ({ put: (k, b, o) => s.put(k, b, o), get: (k) => s.get(k), head: (k) => s.head(k), delete: (ks) => s.delete(ks), getBucketMetadata: () => s.getBucketMetadata(), list });
async function makeR2Node(o: { vaultId: string; id: ReturnType<typeof loadOrCreate>; store: ObjectStore; clock: Clock; seed: number; genesisHash?: string; ring?: KeyRing; extra?: Partial<PollerOptions> }) {
  const localStore = new InMemoryLocalStore(), secureStore = makeSecureStore(), random = makeRandom(o.seed);
  if (o.ring) cacheKeyRing(secureStore, o.ring);
  const memberLog = new MemberLogStore({ vaultId: o.vaultId, objectStore: o.store, localStore, secureStore, recipientId: o.id.deviceId, x25519PrivateKey: () => o.id.x25519PrivateKey(), clock: o.clock, random });
  if (o.genesisHash) await memberLog.pinGenesisHash(o.genesisHash);
  const memberService = createMemberService({ vaultId: o.vaultId, objectStore: o.store, localStore, secureStore, identity: o.id, random, clock: o.clock, memberLog });
  const quarantine = new Quarantine(localStore), vault = new VaultModel(o.id.mainPeer), noteStore = new NoteStore({ localStore, mainPeer: o.id.mainPeer, clock: o.clock });
  const status = new BackupStatusObservable(), verifier = new BatchVerifier({ logger: makeLogger(), clock: o.clock, status });
  const poller = new Poller({ vaultId: o.vaultId, deviceId: o.id.deviceId, vault, noteStore, objectStore: o.store, localStore, platform: makePlatform(), clock: o.clock, logger: makeLogger(), status, verifier, isFetched: () => true, memberService, quarantine, ...o.extra });
  return { localStore, secureStore, memberLog, memberService, quarantine, noteStore, poller };
}
async function addDev(owner: Awaited<ReturnType<typeof makeR2Node>>, signer: ReturnType<typeof loadOrCreate>, ring: KeyRing, dev: ReturnType<typeof loadOrCreate>, name: string) {
  await owner.memberLog.append({ type: 'add', person: { personId: `p-${name}`, displayName: name, role: 'editor' }, device: { deviceId: dev.deviceId, publicKey: dev.publicKey, deviceName: name } }, { signer, keyRing: ring, epoch: 1 });
  await owner.memberService.load();
}

describe('Poller (R2 mode)', () => {
  it('defaults to 90s, polls strictly activeDevices (no updates/ discovery), and refreshes owner join-requests every 15m', async () => {
    expect(DEFAULT_POLL_INTERVAL_SECONDS).toBe(90);
    const vaultId = 'v-r2-active', clock = makeClock(10_000), store = new InMemoryObjectStore({ now: () => clock.now() });
    const [aliceId, bobId, eveId] = [30, 31, 32].map((s) => loadOrCreate(makeSecureStore(), makeRandom(s)));
    const listed: Array<{ prefix: string; delimiter?: string }> = [];
    const alice = await makeR2Node({ vaultId, id: aliceId, store: wrapList(store, (p, o) => { listed.push({ prefix: p, delimiter: o?.delimiter }); return store.list(p, o); }), clock, seed: 33 });
    const { genesisHash } = await alice.memberService.createVault({ displayName: 'Alice', deviceName: 'Mac' }), ring = alice.memberService.getKeyRing()!;
    await addDev(alice, aliceId, ring, bobId, 'Bob');
    const jrSpy = jest.spyOn(alice.memberService, 'refreshJoinRequests');
    await store.put(updateKey(vaultId, bobId.deviceId, 1), makeEncBatch({ vaultId, id: bobId, ring, seq: 1, parts: [{ docId: 'n1', bytes: makeNoteUpdate(bobId.mainPeer, 'from-bob') }] }));
    await store.put(updateKey(vaultId, eveId.deviceId, 1), makeEncBatch({ vaultId, id: eveId, ring, seq: 1, parts: [{ docId: 'n2', bytes: makeNoteUpdate(eveId.mainPeer, 'rogue') }] }));
    expect((await alice.poller.pollNow()).batchesImported).toBe(1);
    expect((await alice.noteStore.get('n1')).getText('text').toString()).toBe('from-bob');
    expect(await alice.noteStore.has('n2')).toBe(false);
    expect(listed.some((l) => (l.prefix === `${vaultId}/updates/` && l.delimiter === '/') || l.prefix.includes(eveId.deviceId) || l.prefix.includes(aliceId.deviceId))).toBe(false);
    expect(await alice.localStore.get('meta', META_CONTIGUOUS_ACCEPTED_SEQ_KEY)).toEqual({ [bobId.deviceId]: 1 });
    expect(jrSpy).toHaveBeenCalledTimes(1);
    clock.advance(5 * 60 * 1000); await alice.poller.pollTick(false); expect(jrSpy).toHaveBeenCalledTimes(1);
    clock.advance(JOIN_REQUESTS_REFRESH_INTERVAL_MS); await alice.poller.pollTick(false); expect(jrSpy).toHaveBeenCalledTimes(2);
    const bob = await makeR2Node({ vaultId, id: bobId, store, clock, seed: 34, genesisHash, ring });
    const bobJrSpy = jest.spyOn(bob.memberService, 'refreshJoinRequests');
    await bob.poller.pollNow(); expect(bobJrSpy).not.toHaveBeenCalled();
    await alice.noteStore.close(); await bob.noteStore.close();
  });
  it('refreshes member log on demand once per poll, warns on missing heads, triggers onNeedsNewEpoch, and halts removed self', async () => {
    const vaultId = 'v-r2-ondemand', clock = makeClock(20_000), store = new InMemoryObjectStore({ now: () => clock.now() });
    const [aliceId, bobId, carolId] = [40, 41, 42].map((s) => loadOrCreate(makeSecureStore(), makeRandom(s)));
    const needsEpoch = jest.fn(async () => undefined), halted: SyncHaltedReason[] = [], warnings: SyncWarning[] = [];
    const alice = await makeR2Node({ vaultId, id: aliceId, store, clock, seed: 43, extra: { onNeedsNewEpoch: needsEpoch } });
    const { genesisHash } = await alice.memberService.createVault({ displayName: 'Alice', deviceName: 'Mac' }), ring1 = alice.memberService.getKeyRing()!;
    await addDev(alice, aliceId, ring1, bobId, 'Bob');
    await alice.poller.pollNow(); expect(needsEpoch).toHaveBeenCalledTimes(1);
    const bob = await makeR2Node({ vaultId, id: bobId, store, clock, seed: 44, genesisHash, ring: ring1, extra: { onSyncHalted: (r) => halted.push(r), onWarning: (w) => warnings.push(w) } });
    await bob.memberService.refreshMemberLog();
    const bobRefreshSpy = jest.spyOn(bob.memberService, 'refreshMemberLog');
    await bob.poller.pollTick(false); expect(bobRefreshSpy).toHaveBeenCalledTimes(0);
    await addDev(alice, aliceId, ring1, carolId, 'Carol');
    const ring2: KeyRing = { vaultId, secrets: [...ring1.secrets, { epoch: 2, secret: makeRandom(45).bytes(32) }] };
    await alice.memberLog.append(await createEpoch(store, aliceId, vaultId, 2, ring2.secrets, [aliceId, bobId, carolId], undefined, { createdAt: clock.now(), random: makeRandom(46) }), { signer: aliceId, keyRing: ring2, epoch: 2 });
    cacheKeyRing(alice.secureStore, ring2); await alice.memberService.load();
    await store.put(updateKey(vaultId, aliceId.deviceId, 1), makeEncBatch({ vaultId, id: aliceId, ring: ring2, epoch: 2, seq: 1, parts: [], memberHeads: alice.memberService.heads() }));
    await store.put(updateKey(vaultId, aliceId.deviceId, 2), makeEncBatch({ vaultId, id: aliceId, ring: ring2, epoch: 2, seq: 2, parts: [], memberHeads: ['a'.repeat(64)] }));
    await store.put(updateKey(vaultId, carolId.deviceId, 1), makeEncBatch({ vaultId, id: carolId, ring: ring2, epoch: 2, seq: 1, parts: [{ docId: 'nc', bytes: makeNoteUpdate(carolId.mainPeer, 'from-carol') }] }));
    expect((await bob.poller.pollTick(false)).batchesImported).toBe(3);
    expect(bobRefreshSpy).toHaveBeenCalledTimes(1);
    expect((await bob.noteStore.get('nc')).getText('text').toString()).toBe('from-carol');
    expect(warnings.some((w) => w.kind === 'missing-member-log')).toBe(true);
    await alice.memberLog.append({ type: 'remove', target: { deviceId: bobId.deviceId }, cutoffs: { [bobId.deviceId]: 0 } }, { signer: aliceId, keyRing: ring2, epoch: 2 });
    const ring3: KeyRing = { vaultId, secrets: [...ring2.secrets, { epoch: 3, secret: makeRandom(47).bytes(32) }] };
    await alice.memberLog.append(await createEpoch(store, aliceId, vaultId, 3, ring3.secrets, [aliceId, carolId], undefined, { createdAt: clock.now(), random: makeRandom(48) }), { signer: aliceId, keyRing: ring3, epoch: 3 });
    await alice.memberService.load();
    await store.put(updateKey(vaultId, aliceId.deviceId, 3), makeEncBatch({ vaultId, id: aliceId, ring: ring3, epoch: 3, seq: 3, parts: [], memberHeads: alice.memberService.heads() }));
    await bob.poller.pollTick(false); expect(halted).toEqual(['removed']);
    await alice.noteStore.close(); await bob.noteStore.close();
  });
  it('holds contiguousAcceptedSeq below quarantine, emits adoption heartbeat, and rechecks quarantine on adoptedCutoffs', async () => {
    const vaultId = 'v-r2-adopt', clock = makeClock(30_000), store = new InMemoryObjectStore({ now: () => clock.now() });
    const [aliceId, bobId, carolId] = [50, 51, 52].map((s) => loadOrCreate(makeSecureStore(), makeRandom(s)));
    const heartbeats: Array<{ adopts?: Record<string, number> } | undefined> = [], listed: string[] = [];
    const alice = await makeR2Node({ vaultId, id: aliceId, store: wrapList(store, (p, o) => { listed.push(p); return store.list(p, o); }), clock, seed: 53 });
    const { genesisHash } = await alice.memberService.createVault({ displayName: 'Alice', deviceName: 'Mac' }), ring = alice.memberService.getKeyRing()!;
    await addDev(alice, aliceId, ring, bobId, 'Bob'); await addDev(alice, aliceId, ring, carolId, 'Carol');
    const bob = await makeR2Node({ vaultId, id: bobId, store, clock, seed: 54, genesisHash, ring, extra: { uploadHeartbeat: async (o) => { heartbeats.push(o); } } });
    await bob.memberService.refreshMemberLog();
    await store.put(updateKey(vaultId, carolId.deviceId, 1), makeEncBatch({ vaultId, id: carolId, ring, seq: 1, parts: [{ docId: 'c1', bytes: makeNoteUpdate(carolId.mainPeer, 'c1') }] }));
    await store.put(updateKey(vaultId, carolId.deviceId, 2), makeEncBatch({ vaultId, id: carolId, ring, seq: 2, parts: [{ docId: 'c2', bytes: makeNoteUpdate(carolId.mainPeer, 'c2') }] }));
    await bob.poller.pollNow();
    expect(await bob.localStore.get('meta', META_CONTIGUOUS_ACCEPTED_SEQ_KEY)).toEqual({ [carolId.deviceId]: 2 });
    await alice.memberLog.append({ type: 'remove', target: { deviceId: carolId.deviceId }, cutoffs: { [carolId.deviceId]: 1 } }, { signer: aliceId, keyRing: ring, epoch: 1 });
    await alice.memberService.load(); await alice.poller.pollNow();
    expect(alice.quarantine.list().map((e) => [e.seq, e.reason])).toEqual([[2, 'removed']]);
    expect(await alice.localStore.get('meta', META_CONTIGUOUS_ACCEPTED_SEQ_KEY)).toEqual({ [carolId.deviceId]: 1 });
    await bob.poller.pollNow(); await bob.poller.pollNow();
    expect(heartbeats).toEqual([{ adopts: { [carolId.deviceId]: 2 } }]);
    await store.put(updateKey(vaultId, bobId.deviceId, 1), makeEncBatch({ vaultId, id: bobId, ring, seq: 1, parts: [], adopts: { [carolId.deviceId]: 2 } }));
    await alice.poller.pollTick(false);
    expect(await alice.localStore.get('meta', META_ADOPTED_CUTOFFS_KEY)).toEqual({ [carolId.deviceId]: 2 });
    expect(alice.quarantine.list()).toHaveLength(0);
    expect((await alice.noteStore.get('c2')).getText('text').toString()).toBe('c2');
    expect(await alice.localStore.get('meta', META_CONTIGUOUS_ACCEPTED_SEQ_KEY)).toEqual({ [bobId.deviceId]: 1, [carolId.deviceId]: 2 });
    listed.length = 0; await alice.poller.pollTick(false);
    expect(listed.some((p) => p.includes(carolId.deviceId))).toBe(false);
    await alice.noteStore.close(); await bob.noteStore.close();
  });
  it('handles covered/uncovered gaps, retryMissing clearing, overwritten-update warnings, and 403 auth-denied halt', async () => {
    const vaultId = 'v-r2-gaps', clock = makeClock(40_000), store = new InMemoryObjectStore({ now: () => clock.now() });
    const [aliceId, bobId] = [60, 61].map((s) => loadOrCreate(makeSecureStore(), makeRandom(s)));
    const warnings: SyncWarning[] = [], cleared: string[] = [], halted: SyncHaltedReason[] = [], catchUp = jest.fn(async () => undefined);
    let globalCovered: Record<string, number> = {};
    const alice = await makeR2Node({ vaultId, id: aliceId, store, clock, seed: 62, extra: { getGlobalCovered: () => globalCovered, onSnapshotCatchUpNeeded: catchUp, onWarning: (w) => warnings.push(w), onClearWarning: (id) => cleared.push(id), onSyncHalted: (r) => halted.push(r) } });
    await alice.memberService.createVault({ displayName: 'Alice', deviceName: 'Mac' });
    const ring = alice.memberService.getKeyRing()!;
    await addDev(alice, aliceId, ring, bobId, 'Bob');
    const k2 = updateKey(vaultId, bobId.deviceId, 2);
    await store.put(updateKey(vaultId, bobId.deviceId, 1), makeEncBatch({ vaultId, id: bobId, ring, seq: 1, parts: [{ docId: 'g1', bytes: makeNoteUpdate(bobId.mainPeer, 'one') }] }));
    await store.put(k2, makeEncBatch({ vaultId, id: bobId, ring, seq: 2, parts: [{ docId: 'g2', bytes: makeNoteUpdate(bobId.mainPeer, 'two') }] }));
    store.simulateHide(k2);
    await store.put(updateKey(vaultId, bobId.deviceId, 3), makeEncBatch({ vaultId, id: bobId, ring, seq: 3, parts: [{ docId: 'g3', bytes: makeNoteUpdate(bobId.mainPeer, 'three') }] }));
    await alice.poller.pollNow();
    expect(warnings.some((w) => w.kind === 'missing-update' && w.key === k2 && w.helpPath === RESTORE_HIDDEN_FILE_HELP_PATH)).toBe(true);
    expect(await alice.localStore.get('meta', META_MISSING_SEQS_KEY)).toEqual({ [bobId.deviceId]: [2] });
    expect(await alice.localStore.get('meta', META_CONTIGUOUS_ACCEPTED_SEQ_KEY)).toEqual({ [bobId.deviceId]: 1 });
    store.simulateRestore(k2);
    expect(await alice.poller.retryMissing()).toBe(1);
    expect(cleared).toContain(`missing-update:${k2}`);
    expect((await alice.noteStore.get('g2')).getText('text').toString()).toBe('two');
    expect(await alice.localStore.get('meta', META_CONTIGUOUS_ACCEPTED_SEQ_KEY)).toEqual({ [bobId.deviceId]: 3 });
    const k4 = updateKey(vaultId, bobId.deviceId, 4);
    await store.put(updateKey(vaultId, bobId.deviceId, 5), makeEncBatch({ vaultId, id: bobId, ring, seq: 5, parts: [] }));
    await alice.poller.pollTick(false);
    store.simulateOverwrite(k4, new Uint8Array([1, 2, 3, 4]));
    await alice.poller.retryMissing();
    expect(warnings.some((w) => w.kind === 'overwritten-update' && w.key === k4)).toBe(true);
    globalCovered = { [bobId.deviceId]: 7 };
    await store.put(updateKey(vaultId, bobId.deviceId, 8), makeEncBatch({ vaultId, id: bobId, ring, seq: 8, parts: [] }));
    await alice.poller.pollTick(false);
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(warnings.some((w) => w.kind === 'missing-update' && w.key?.endsWith('000000000006'))).toBe(false);
    const denied = await makeR2Node({ vaultId, id: aliceId, store: wrapList(store, async () => { throw new ObjectStoreError('list', 403, 'AccessDenied'); }), clock, seed: 63, extra: { onSyncHalted: (r) => halted.push(r) } });
    expect((await denied.poller.pollNow()).hadError).toBe(true);
    expect(halted).toEqual(['auth-denied']);
    await alice.noteStore.close(); await denied.noteStore.close();
  });
});
