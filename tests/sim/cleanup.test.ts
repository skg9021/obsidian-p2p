import fc from 'fast-check';
import {
  BackupStatusObservable, BatchVerifier, Clock, Compactor, ContentFetcher, DAY_MS,
  DeviceIdentity, InMemoryLocalStore, InMemoryObjectStore, KeyRing, Logger, MemberService,
  MemberState, NoteStore, ObjectStore, OwnerGarbageCollector, Outbox, PlatformEnv, Poller,
  Quarantine, Random, SecureStore, Uploader, VAULT_DOC_ID, VaultModel, blobKey, catchUpVault,
  computeGlobalCovered, isProtectedKey, loadMergedManifest, loadOrCreate,
  memberLogKey, parseSeq, sha256Hex, vaultJsonKey,
} from '../../src/core/index';

const enc = new TextEncoder(), REGRESSION_SEEDS = [1, 7, 42, 1337, 20261231], DOC_IDS = ['doc-alpha', 'doc-beta'];
const BLOB_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), BLOB_HASH = sha256Hex(BLOB_BYTES);
const mkClock = (t = 10 * DAY_MS): Clock & { advance(ms: number): void } => ({ now: () => t, advance: (ms) => { t += ms; }, setTimeout: () => 0, clearTimeout: () => undefined });
const mkSecure = (): SecureStore => { const m = new Map<string, string>(); return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), delete: (k) => void m.delete(k) }; };
const mkRand = (s: number): Random => ({ bytes: (n) => Uint8Array.from({ length: n }, () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 24) & 0xff) });
const noopLog: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const [O1_ID, O2_ID, SLOW_ID, FRESH_ID] = [11, 22, 33, 44].map((s) => loadOrCreate(mkSecure(), mkRand(s)));

type CleanupOp =
  | { kind: 'edit'; dev: number; docIdx: number; flush: boolean }
  | { kind: 'poll'; dev: number }
  | { kind: 'compact'; ownerIdx: number }
  | { kind: 'concurrent-gc' }
  | { kind: 'concurrent-compact-gc'; compactorIdx: number }
  | { kind: 'crash'; ownerIdx: number }
  | { kind: 'toggle-slow' }
  | { kind: 'advance'; days: number };

const opArb: fc.Arbitrary<CleanupOp> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('edit' as const), dev: fc.integer({ min: 0, max: 2 }), docIdx: fc.integer({ min: 0, max: 1 }), flush: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('poll' as const), dev: fc.integer({ min: 0, max: 2 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('compact' as const), ownerIdx: fc.integer({ min: 0, max: 1 }) }) },
  { weight: 3, arbitrary: fc.constant({ kind: 'concurrent-gc' as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('concurrent-compact-gc' as const), compactorIdx: fc.integer({ min: 0, max: 1 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('crash' as const), ownerIdx: fc.integer({ min: 0, max: 1 }) }) },
  { weight: 2, arbitrary: fc.constant({ kind: 'toggle-slow' as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('advance' as const), days: fc.integer({ min: 1, max: 3 }) }) },
);

const MEMBER_STATE: MemberState = {
  genesisHash: '00'.repeat(32),
  persons: new Map([['p1', { personId: 'p1', displayName: 'Alice', role: 'owner' }], ['p2', { personId: 'p2', displayName: 'Alice2', role: 'owner' }], ['p3', { personId: 'p3', displayName: 'Bob', role: 'editor' }], ['p4', { personId: 'p4', displayName: 'Carol', role: 'editor' }]]),
  knownDevices: new Map([
    [O1_ID.deviceId, { deviceId: O1_ID.deviceId, publicKey: O1_ID.publicKey, deviceName: 'O1', personId: 'p1' }],
    [O2_ID.deviceId, { deviceId: O2_ID.deviceId, publicKey: O2_ID.publicKey, deviceName: 'O2', personId: 'p2' }],
    [SLOW_ID.deviceId, { deviceId: SLOW_ID.deviceId, publicKey: SLOW_ID.publicKey, deviceName: 'Slow', personId: 'p3' }],
    [FRESH_ID.deviceId, { deviceId: FRESH_ID.deviceId, publicKey: FRESH_ID.publicKey, deviceName: 'Fresh', personId: 'p4' }],
  ]),
  activeDevices: new Set([O1_ID.deviceId, O2_ID.deviceId, SLOW_ID.deviceId, FRESH_ID.deviceId]),
  owners: new Set([O1_ID.deviceId, O2_ID.deviceId]),
  removed: {},
  epoch: { n: 1, recipients: [O1_ID.deviceId, O2_ID.deviceId, SLOW_ID.deviceId, FRESH_ID.deviceId], entryHash: '00'.repeat(32) },
};

async function runCleanupProperty(ops: readonly CleanupOp[], seed: number): Promise<{ deletedUpdates: number }> {
  const vaultId = `m7prop${String(seed).padStart(10, '0')}`, clock = mkClock();
  const ring: KeyRing = { vaultId, secrets: [{ epoch: 1, secret: mkRand(seed).bytes(32) }] };
  const rawBucket = new InMemoryObjectStore({ now: () => clock.now(), metadata: { versioning: 'enabled', lifecycle: 'configured', hiddenVersionDays: 30 } });
  const checkVerifier = new BatchVerifier({ logger: noopLog, clock, status: new BackupStatusObservable() });

  await rawBucket.put(vaultJsonKey(vaultId), enc.encode(JSON.stringify({ formatVersion: 1, vaultId })));
  await rawBucket.put(memberLogKey(vaultId, 0, 'aaaaaaaaaaaaaaaa'), new Uint8Array([1, 2, 3]));
  await rawBucket.put(blobKey(vaultId, BLOB_HASH), BLOB_BYTES);

  let manifestVer = 0, preStepCovered: Record<string, number> = {}, deletedUpdates = 0;
  const violations: string[] = [], updateRe = new RegExp(`^${vaultId}/updates/([^/]+)/(\\d+)$`);
  const readBucketCovered = async () => computeGlobalCovered(await loadMergedManifest({ vaultId, objectStore: rawBucket, verifier: checkVerifier, logger: noopLog, getKeyRing: () => ring, allowedSigners: MEMBER_STATE.owners }));
  const store: ObjectStore = {
    async put(k, b, o) { const r = await rawBucket.put(k, b, o); if (k.includes('/snapshots/manifest/')) manifestVer += 1; return r; },
    get: (k) => rawBucket.get(k), head: (k) => rawBucket.head(k), list: (p, o) => rawBucket.list(p, o), getBucketMetadata: (p) => rawBucket.getBucketMetadata(p),
    async delete(keys) {
      const live = await readBucketCovered();
      for (const k of keys) {
        if (isProtectedKey(k)) violations.push(`protected:${k}`);
        const m = updateRe.exec(k);
        if (m) {
          const dev = m[1], seq = parseSeq(k), allowed = Math.max(live[dev] ?? 0, preStepCovered[dev] ?? 0);
          if (seq > allowed) violations.push(`uncovered:${k}:seq=${seq}:allowed=${allowed}`);
          deletedUpdates += 1;
        }
      }
      return rawBucket.delete(keys);
    },
  };

  const memberStub = {
    state: () => MEMBER_STATE, load: async () => MEMBER_STATE, getKeyRing: () => ring,
    refreshMemberLog: async () => ({ state: MEMBER_STATE, changed: false, invalid: [] }),
    heads: () => [], missingHeads: () => [], refreshJoinRequests: async () => [],
  } as unknown as MemberService;

  const mkPeer = (id: DeviceIdentity, pSeed: number) => {
    const localStore = new InMemoryLocalStore(), onlineRef = { online: true }, fetched = new Set<string>(DOC_IDS);
    const platform: PlatformEnv = { isOnline: () => onlineRef.online, isWifiOrDesktop: () => true };
    let ownerView: Awaited<ReturnType<typeof loadMergedManifest>> | null = null, seenVer = -1, unsubVault: (() => void) | null = null, restarts = 0;
    let vault!: VaultModel, noteStore!: NoteStore, outbox!: Outbox, verifier!: BatchVerifier, quarantine!: Quarantine, uploader!: Uploader, poller!: Poller, compactor!: Compactor, fetcher!: ContentFetcher, gc!: OwnerGarbageCollector;

    const refreshView = async (force = false) => {
      if (!force && ownerView !== null && seenVer === manifestVer) return ownerView;
      seenVer = manifestVer;
      ownerView = await loadMergedManifest({ vaultId, objectStore: store, verifier, logger: noopLog, getKeyRing: () => ring, allowedSigners: MEMBER_STATE.owners });
      return ownerView;
    };
    const persist = async () => { await localStore.put('meta', 'vault:snap', vault.export('snapshot')); await noteStore.flush(); };
    const build = async (isRestart: boolean) => {
      const rand = mkRand(pSeed + ++restarts * 71), status = new BackupStatusObservable();
      verifier = new BatchVerifier({ logger: noopLog, clock, status });
      outbox = new Outbox(localStore, clock); quarantine = new Quarantine(localStore); vault = new VaultModel(id.mainPeer);
      const savedVault = await localStore.get<Uint8Array>('meta', 'vault:snap');
      if (savedVault) vault.import(savedVault);
      noteStore = new NoteStore({ localStore, mainPeer: id.mainPeer, clock, onLocalUpdate: ({ docId, bytes, bridgeK }) => { if (bytes.length) void outbox.append({ docId, bytes, ...(bridgeK !== undefined ? { bridgeK } : {}) }); } });
      if (isRestart) for (const e of await outbox.peekAll()) if (e.bytes.length) { if (e.docId === VAULT_DOC_ID) vault.import(e.bytes); else await noteStore.importBatch(e.docId, [e.bytes]); }
      unsubVault = vault.subscribeLocalUpdates((b) => { if (b.length) void outbox.append({ docId: VAULT_DOC_ID, bytes: b }); });
      uploader = new Uploader({ vaultId, identity: id, vault, outbox, objectStore: store, localStore, platform, clock, logger: noopLog, status, random: rand, getKeyRing: () => ring, getCurrentEpoch: () => 1, onBeforeOutboxRemove: persist });
      compactor = new Compactor({ vaultId, identity: id, vault, noteStore, outbox, objectStore: store, localStore, platform, clock, logger: noopLog, verifier, getFetchedDocs: () => fetched, getKeyRing: () => ring, getCurrentEpoch: () => 1, getMemberState: () => MEMBER_STATE, random: rand, onOwnerViewUpdated: (v) => { ownerView = Object.assign(v, { lastOwnerSnapshotAt: clock.now() }); } });
      fetcher = new ContentFetcher({ vaultId, vault, noteStore, outbox, objectStore: store, localStore, platform, logger: noopLog, verifier, clock, getFetchedDocs: () => fetched, markFetched: (d) => fetched.add(d), unmarkFetched: (d) => fetched.delete(d), onViewInvalidated: async () => undefined, getKeyRing: () => ring, getMemberState: () => MEMBER_STATE });
      poller = new Poller({
        vaultId, deviceId: id.deviceId, vault, noteStore, objectStore: store, localStore, platform, clock, logger: noopLog, status, verifier,
        isFetched: () => true, memberService: memberStub, quarantine, getGlobalCovered: () => (ownerView ? computeGlobalCovered(ownerView) : {}),
        onSnapshotCatchUpNeeded: async () => {
          const cu = await catchUpVault({ vaultId, myDeviceId: id.deviceId, vault, objectStore: store, localStore, verifier, logger: noopLog, clock, getKeyRing: () => ring, getMemberState: () => MEMBER_STATE });
          ownerView = Object.assign(cu.mergedManifest, { lastOwnerSnapshotAt: cu.lastOwnerSnapshotAt }); seenVer = manifestVer;
          for (const docId of Array.from(fetched)) { fetched.delete(docId); await fetcher.fetch(docId); }
          await persist();
        },
        onRemoteChanged: persist,
      });
      gc = new OwnerGarbageCollector({ vaultId, identity: id, objectStore: store, localStore, platform, clock, logger: noopLog, quarantine, getMemberState: () => MEMBER_STATE, getOwnerView: () => ownerView, getKeyRing: () => ring, random: rand, gcGraceDays: 2, gcIntervalDays: 1 });
      if (isRestart && onlineRef.online) await uploader.flushNow();
    };
    return {
      onlineRef, init: () => build(false),
      async edit(docId: string, tok: string, flush: boolean) {
        if (!vault.hasDocId(docId)) vault.createFile(`${docId}.md`, 'md', docId);
        const doc = await noteStore.get(docId), t = doc.getText('text');
        t.insert(t.length, `${tok}\n`); doc.commit(); await outbox.drain(); await persist();
        if (flush && onlineRef.online) await uploader.flushNow();
      },
      async flush() { await outbox.drain(); return onlineRef.online ? (await uploader.flushNow()).uploaded : false; },
      async poll() { if (!onlineRef.online) return false; await refreshView(); return (await poller.pollNow()).batchesImported > 0; },
      async compact() { if (!onlineRef.online) return false; await outbox.drain(); if ((await outbox.count()) > 0) await uploader.flushNow(); const r = await compactor.compactNow(); if (r.compacted) await refreshView(true); return r.compacted; },
      async runGc() { if (!onlineRef.online) return; await refreshView(); await gc.runCleanup(); },
      async crashAndRestart() { unsubVault?.(); await build(true); },
      async readText(docId: string) { return (await noteStore.get(docId)).getText('text').toString(); },
      async close() { unsubVault?.(); gc?.stop(); poller?.stop(); uploader?.stop(); compactor?.stop(); await noteStore?.close(); },
    };
  };

  const peers = [mkPeer(O1_ID, seed * 7 + 1), mkPeer(O2_ID, seed * 7 + 2), mkPeer(SLOW_ID, seed * 7 + 3)];
  for (const p of peers) await p.init();
  const [o1, o2, slow] = peers, owners = [o1, o2], tokensByDoc = new Map<string, string[]>([['doc-alpha', ['[init]']]]);
  let tokN = 0;

  try {
    await o1.edit('doc-alpha', '[init]', true); await o2.poll(); await slow.poll();
    for (const op of ops) {
      switch (op.kind) {
        case 'edit': {
          const docId = DOC_IDS[op.docIdx], tok = `[t${++tokN}:d${op.dev}]`;
          await peers[op.dev].edit(docId, tok, op.flush);
          tokensByDoc.set(docId, [...(tokensByDoc.get(docId) ?? []), tok]);
          break;
        }
        case 'poll': await peers[op.dev].poll(); break;
        case 'compact': await owners[op.ownerIdx].compact(); break;
        case 'concurrent-gc': clock.advance(3 * DAY_MS); preStepCovered = await readBucketCovered(); await Promise.all([o1.runGc(), o2.runGc()]); break;
        case 'concurrent-compact-gc': clock.advance(3 * DAY_MS); preStepCovered = await readBucketCovered(); await Promise.all([owners[op.compactorIdx].compact(), owners[1 - op.compactorIdx].runGc()]); break;
        case 'crash': await owners[op.ownerIdx].crashAndRestart(); break;
        case 'toggle-slow': slow.onlineRef.online = !slow.onlineRef.online; break;
        case 'advance': clock.advance(op.days * DAY_MS); break;
      }
    }

    slow.onlineRef.online = true;
    for (let r = 0; r < 3; r++) {
      let active = false;
      for (const p of peers) if (await p.flush()) active = true;
      for (const p of peers) if (await p.poll()) active = true;
      if (!active) break;
    }
    await o1.compact(); clock.advance(3 * DAY_MS); preStepCovered = await readBucketCovered();
    await Promise.all([o1.runGc(), o2.runGc()]); await slow.poll();

    const freshLocal = new InMemoryLocalStore(), freshVault = new VaultModel(FRESH_ID.mainPeer), freshNotes = new NoteStore({ localStore: freshLocal, mainPeer: FRESH_ID.mainPeer, clock });
    const freshFetched = new Set<string>(), freshVerifier = new BatchVerifier({ logger: noopLog, clock, status: new BackupStatusObservable() });
    await catchUpVault({ vaultId, myDeviceId: FRESH_ID.deviceId, vault: freshVault, objectStore: store, localStore: freshLocal, verifier: freshVerifier, logger: noopLog, clock, getKeyRing: () => ring, getMemberState: () => MEMBER_STATE });
    const freshFetcher = new ContentFetcher({
      vaultId, vault: freshVault, noteStore: freshNotes, outbox: new Outbox(freshLocal, clock), objectStore: store, localStore: freshLocal,
      platform: { isOnline: () => true, isWifiOrDesktop: () => true }, logger: noopLog, verifier: freshVerifier, clock,
      getFetchedDocs: () => freshFetched, markFetched: (d) => freshFetched.add(d), unmarkFetched: (d) => freshFetched.delete(d),
      onViewInvalidated: async () => undefined, getKeyRing: () => ring, getMemberState: () => MEMBER_STATE,
    });

    expect(violations).toEqual([]);
    expect(await rawBucket.head(vaultJsonKey(vaultId))).toBe(true);
    expect(await rawBucket.head(blobKey(vaultId, BLOB_HASH))).toBe(true);
    expect((await rawBucket.list(`${vaultId}/members/log/`)).entries.length).toBeGreaterThanOrEqual(1);
    expect((await rawBucket.list(`${vaultId}/gc-log/`)).entries.length).toBeGreaterThanOrEqual(1);

    for (const docId of Array.from(tokensByDoc.keys()).sort()) {
      expect(await freshFetcher.fetch(docId)).toBe(true);
      const ref = await o1.readText(docId);
      expect(await o2.readText(docId)).toBe(ref);
      expect(await slow.readText(docId)).toBe(ref);
      expect((await freshNotes.get(docId)).getText('text').toString()).toBe(ref);
      for (const tok of tokensByDoc.get(docId) ?? []) expect(ref).toContain(tok);
    }
    await freshNotes.close();
    return { deletedUpdates };
  } finally {
    for (const p of peers) await p.close();
  }
}

describe('M7 owner cleanup property simulation (Item 35, fast-check)', () => {
  it('deletes covered old updates across concurrent owners while preserving protected prefixes and fresh-device parity', async () => {
    const res = await runCleanupProperty([
      { kind: 'edit', dev: 0, docIdx: 0, flush: true }, { kind: 'edit', dev: 1, docIdx: 1, flush: true },
      { kind: 'toggle-slow' }, { kind: 'compact', ownerIdx: 0 }, { kind: 'concurrent-gc' },
      { kind: 'edit', dev: 1, docIdx: 0, flush: false }, { kind: 'crash', ownerIdx: 1 }, { kind: 'concurrent-compact-gc', compactorIdx: 0 },
    ], 99);
    expect(res.deletedUpdates).toBeGreaterThan(0);
  });

  it('property: two-owner cleanup during concurrent compaction, crashes, and slow devices never loses data (200 runs)', async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 3, maxLength: 6 }), fc.integer({ min: 1, max: 100_000 }), async (ops, seed) => { await runCleanupProperty(ops, seed); }), { numRuns: 200 });
  }, 120_000);

  it.each(REGRESSION_SEEDS)('regression seed %i preserves cleanup invariants and fresh-device parity', async (seed) => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 6 }), async (ops) => { await runCleanupProperty(ops, seed); }), { numRuns: 2, seed });
  }, 30_000);
});
