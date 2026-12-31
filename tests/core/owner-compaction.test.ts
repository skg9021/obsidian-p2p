import { LoroDoc } from 'loro-crdt';
import { KeyRing, dataKey, sealPayload } from '../../src/core/members/crypto';
import type { MemberState } from '../../src/core/members/log';
import { NoteStore } from '../../src/core/model/note-store';
import { VaultModel } from '../../src/core/model/vault-model';
import { Clock, Logger, ObjectStore, PlatformEnv, Random, SecureStore } from '../../src/core/ports';
import {
  Compactor, ManifestDocEntry, catchUpVault, computeGlobalCovered,
  encodeManifestEnvelope, encodeSnapshotEnvelope, loadMergedManifest, textSha256Hex, versionVectorToRecord,
} from '../../src/core/sync/compactor';
import { ContentFetcher, checkDivergence } from '../../src/core/sync/content-fetcher';
import { DeviceIdentity, loadOrCreate } from '../../src/core/sync/device-identity';
import { BackupStatusObservable, SyncWarning } from '../../src/core/sync/diagnostics';
import { FORMAT_VERSION, MIN_READER_VERSION, VAULT_DOC_ID, encodeEnvelope, manifestKey, snapshotKey, updateKey } from '../../src/core/sync/envelope';
import { Outbox } from '../../src/core/sync/outbox';
import { DOC_BATCHES_META_KEY, DocBatchesIndex, Poller } from '../../src/core/sync/poller';
import { sha256Hex } from '../../src/core/sync/store-utils';
import { BatchVerifier } from '../../src/core/sync/verifier';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';

const VAULT = 'm6vault000000001';
const makeClock = (t = 1_000_000): Clock & { advance(ms: number): void } => ({ now: () => t, advance: (ms) => { t += ms; }, setTimeout: () => 0, clearTimeout: () => undefined });
const makeSecure = (): SecureStore => { const m = new Map<string, string>(); return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), delete: (k) => void m.delete(k) }; };
const makeRand = (s: number): Random => ({ bytes: (n) => { const o = new Uint8Array(n); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; o[i] = (s >>> 24) & 0xff; } return o; } });
const makeLogger = (warns?: unknown[]): Logger => ({ debug: () => undefined, info: () => undefined, warn: (_m, d) => { warns?.push(d); }, error: () => undefined });
const online: PlatformEnv = { isOnline: () => true, isWifiOrDesktop: () => true };

function makeDoc(peer: bigint, text: string): LoroDoc {
  const d = new LoroDoc(); d.setPeerId(peer); d.getText('text').insert(0, text); d.commit(); return d;
}

function makeSetup(seed: number) {
  const clock = makeClock(), store = new InMemoryObjectStore({ now: () => clock.now() });
  const owner = loadOrCreate(makeSecure(), makeRand(seed)), editor = loadOrCreate(makeSecure(), makeRand(seed + 1)), removedOwner = loadOrCreate(makeSecure(), makeRand(seed + 2));
  const ring: KeyRing = { vaultId: VAULT, secrets: [{ epoch: 1, secret: new Uint8Array(32).fill(0x5a) }] };
  const state: MemberState = {
    genesisHash: 'g0',
    persons: new Map([['p-own', { personId: 'p-own', displayName: 'Alice', role: 'owner' }], ['p-ed', { personId: 'p-ed', displayName: 'Bob', role: 'editor' }]]),
    knownDevices: new Map([
      [owner.deviceId, { deviceId: owner.deviceId, publicKey: owner.publicKey, deviceName: 'OwnerMac', personId: 'p-own' }],
      [editor.deviceId, { deviceId: editor.deviceId, publicKey: editor.publicKey, deviceName: 'BobPhone', personId: 'p-ed' }],
      [removedOwner.deviceId, { deviceId: removedOwner.deviceId, publicKey: removedOwner.publicKey, deviceName: 'OldOwner', personId: 'p-own' }],
    ]),
    activeDevices: new Set([owner.deviceId, editor.deviceId]), owners: new Set([owner.deviceId]),
    removed: { [removedOwner.deviceId]: { cutoff: 1, removalEpoch: 1 } },
    epoch: { n: 1, recipients: [owner.deviceId, editor.deviceId], entryHash: 'e1' },
  };
  const verifier = new BatchVerifier({ logger: makeLogger(), clock, status: new BackupStatusObservable() });
  const encBatch = (signer: DeviceIdentity, seq: number, parts: Array<{ docId: string; bytes: Uint8Array }>, rSeed: number) => {
    const plain = new Uint8Array(parts.reduce((a, p) => a + p.bytes.length, 0)), hdrParts = [];
    let off = 0;
    for (const p of parts) { plain.set(p.bytes, off); hdrParts.push({ docId: p.docId, offset: off, length: p.bytes.length }); off += p.bytes.length; }
    const k = dataKey(VAULT, 1, ring.secrets[0].secret);
    return encodeEnvelope({ kind: 'batch', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion: '0.2.0', loroVersion: '1.21.1', encryption: 'data-key', epoch: 1, vaultId: VAULT, deviceId: signer.deviceId, publicKey: signer.publicKey, seq, createdAt: 1000 + seq, parts: hdrParts }, (raw) => sealPayload(k, plain, raw, makeRand(rSeed)), (b) => signer.sign(b));
  };
  const mkPeer = (id: DeviceIdentity, fetched = new Set<string>(), onWarning?: (w: SyncWarning) => void, objectStore: ObjectStore = store) => {
    const localStore = new InMemoryLocalStore(), vault = new VaultModel(id.mainPeer), noteStore = new NoteStore({ localStore, mainPeer: id.mainPeer, clock }), outbox = new Outbox(localStore, clock);
    const compactor = new Compactor({ vaultId: VAULT, identity: id, vault, noteStore, outbox, objectStore, localStore, platform: online, clock, logger: makeLogger(), verifier, getFetchedDocs: () => fetched, getKeyRing: () => ring, getMemberState: () => state, random: makeRand(seed + 7), onWarning });
    const fetcher = new ContentFetcher({ vaultId: VAULT, vault, noteStore, outbox, objectStore, localStore, platform: online, logger: makeLogger(), verifier, clock, getFetchedDocs: () => fetched, markFetched: (d) => fetched.add(d), unmarkFetched: (d) => fetched.delete(d), onViewInvalidated: async () => undefined, getKeyRing: () => ring, getMemberState: () => state, onWarning });
    return { localStore, vault, noteStore, outbox, compactor, fetcher, fetched };
  };
  return { clock, store, owner, editor, removedOwner, ring, state, verifier, encBatch, mkPeer };
}

describe('M6 owner-only compaction, verified snapshot reads, and §13 divergence check', () => {
  it('blocks editors from compacting and never writes under snapshots/', async () => {
    const s = makeSetup(10), ed = s.mkPeer(s.editor, new Set(['doc-1']));
    ed.vault.createFile('Note.md', 'md', 'doc-1');
    await ed.compactor.recordBatches(500);
    expect(await ed.compactor.shouldCompact()).toBe(false);
    expect(await ed.compactor.compactNow()).toEqual({ compacted: false, reason: 'not-owner', compactedDocIds: [] });
    const listed = await s.store.list(`${VAULT}/snapshots/`);
    expect([listed.entries.length, listed.prefixes.length]).toEqual([0, 0]);
    await ed.noteStore.close();
  });

  it('rebuilds unfetched docs to exact parity, keys snapshots by wire hash, sets textHash, skips binary, and advances unchanged covered', async () => {
    const s = makeSetup(20), own = s.mkPeer(s.owner, new Set(['doc-keep']));
    own.vault.createFile('Unfetched.md', 'md', 'doc-u'); own.vault.createFile('Keep.md', 'md', 'doc-keep'); own.vault.createFile('Pic.png', 'binary', 'doc-bin');
    const dk = await own.noteStore.get('doc-keep'); dk.getText('text').insert(0, 'Stable'); dk.commit();
    expect((await own.compactor.compactNow()).compacted).toBe(true);
    const keepSnap1 = (await loadMergedManifest({ vaultId: VAULT, objectStore: s.store, verifier: s.verifier, logger: makeLogger(), getKeyRing: () => s.ring, allowedSigners: s.state.owners })).get('doc-keep')!.entries[0].snapshot;

    const edDoc = makeDoc(s.editor.mainPeer, 'Hello'), b1 = edDoc.export({ mode: 'update' }), v1 = edDoc.version();
    edDoc.getText('text').insert(5, ' World'); edDoc.commit();
    const b2 = edDoc.export({ mode: 'update', from: v1 });
    await s.store.put(updateKey(VAULT, s.editor.deviceId, 1), s.encBatch(s.editor, 1, [{ docId: 'doc-u', bytes: b1 }, { docId: 'doc-bin', bytes: b1 }], 26));
    await s.store.put(updateKey(VAULT, s.editor.deviceId, 2), s.encBatch(s.editor, 2, [{ docId: 'doc-u', bytes: b2 }], 27));
    await own.localStore.put('meta', 'contiguousAcceptedSeq', { [s.editor.deviceId]: 2 });
    await own.localStore.put<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY, { 'doc-u': [{ deviceId: s.editor.deviceId, seq: 1 }, { deviceId: s.editor.deviceId, seq: 2 }], 'doc-bin': [{ deviceId: s.editor.deviceId, seq: 1 }] });

    const res2 = await own.compactor.compactNow();
    expect([res2.compacted, res2.compactedDocIds.includes('doc-u'), res2.compactedDocIds.includes('doc-bin'), res2.compactedDocIds.includes('doc-keep'), await own.noteStore.has('doc-u')]).toEqual([true, true, false, false, false]);
    const m2 = await loadMergedManifest({ vaultId: VAULT, objectStore: s.store, verifier: s.verifier, logger: makeLogger(), getKeyRing: () => s.ring, allowedSigners: s.state.owners });
    const uEntry = m2.get('doc-u')!.entries[0];
    expect([m2.get(VAULT_DOC_ID)!.entries[0].textHash, uEntry.textHash, uEntry.vv]).toEqual([undefined, textSha256Hex('Hello World'), versionVectorToRecord(edDoc.version())]);
    expect(sha256Hex((await s.store.get(snapshotKey(VAULT, 'doc-u', uEntry.snapshot)))!)).toBe(uEntry.snapshot);
    expect([m2.get('doc-keep')!.entries[0].snapshot, m2.get('doc-keep')!.covered[s.editor.deviceId], computeGlobalCovered(m2)[s.editor.deviceId]]).toEqual([keepSnap1, 2, 2]);
    await own.noteStore.close();
  });

  it('skips unfetched doc when a batch fails verification and never advances covered past quarantined seq', async () => {
    const s = makeSetup(30), rogue = loadOrCreate(makeSecure(), makeRand(39)), own = s.mkPeer(s.owner);
    const d1 = makeDoc(s.editor.mainPeer, 'Good'), dSpoof = makeDoc(rogue.mainPeer, 'Spoof');
    await s.store.put(updateKey(VAULT, s.editor.deviceId, 1), s.encBatch(s.editor, 1, [{ docId: 'doc-ok', bytes: d1.export({ mode: 'update' }) }, { docId: 'doc-bad', bytes: d1.export({ mode: 'update' }) }], 31));
    await s.store.put(updateKey(VAULT, s.editor.deviceId, 2), s.encBatch(s.editor, 2, [{ docId: 'doc-bad', bytes: dSpoof.export({ mode: 'update' }) }], 32));
    await own.localStore.put('meta', 'contiguousAcceptedSeq', { [s.editor.deviceId]: 1 });
    await own.localStore.put<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY, { 'doc-ok': [{ deviceId: s.editor.deviceId, seq: 1 }], 'doc-bad': [{ deviceId: s.editor.deviceId, seq: 1 }, { deviceId: s.editor.deviceId, seq: 2 }] });

    const res = await own.compactor.compactNow();
    expect([res.compacted, res.compactedDocIds.includes('doc-ok'), res.compactedDocIds.includes('doc-bad')]).toEqual([true, true, false]);
    const merged = await loadMergedManifest({ vaultId: VAULT, objectStore: s.store, verifier: s.verifier, logger: makeLogger(), getKeyRing: () => s.ring, allowedSigners: s.state.owners });
    expect([merged.has('doc-bad'), merged.get('doc-ok')!.covered[s.editor.deviceId], computeGlobalCovered(merged)[s.editor.deviceId]]).toEqual([false, 1, 1]);
    await own.noteStore.close();
  });

  it('ignores non-owner and removed-owner manifests with once-per-device warning, tracks lastOwnerSnapshotAt, and replays from seq 1', async () => {
    const s = makeSetup(40), rogueStore = s.store.rogue(), badDoc = makeDoc(s.editor.mainPeer, 'FORGED');
    const badWire = encodeSnapshotEnvelope({ vaultId: VAULT, identity: s.editor, snapshotBytes: badDoc.export({ mode: 'snapshot' }), createdAt: 10, keyRing: s.ring, epoch: 1, random: makeRand(41) });
    const badHash = sha256Hex(badWire);
    await rogueStore.put(snapshotKey(VAULT, 'doc-1', badHash), badWire);
    const fakeMan = { docs: { [VAULT_DOC_ID]: { snapshot: 'v', vv: {}, covered: { [s.editor.deviceId]: 1 } }, 'doc-1': { snapshot: badHash, vv: versionVectorToRecord(badDoc.version()), covered: { [s.editor.deviceId]: 1 } } } };
    await rogueStore.put(manifestKey(VAULT, s.editor.deviceId, 1), encodeManifestEnvelope({ vaultId: VAULT, identity: s.editor, manifestNum: 1, manifest: fakeMan, createdAt: 10, keyRing: s.ring, epoch: 1, random: makeRand(42) }));
    await rogueStore.put(manifestKey(VAULT, s.editor.deviceId, 2), encodeManifestEnvelope({ vaultId: VAULT, identity: s.editor, manifestNum: 2, manifest: fakeMan, createdAt: 20, keyRing: s.ring, epoch: 1, random: makeRand(43) }));
    await rogueStore.put(manifestKey(VAULT, s.removedOwner.deviceId, 1), encodeManifestEnvelope({ vaultId: VAULT, identity: s.removedOwner, manifestNum: 1, manifest: fakeMan, createdAt: 30, keyRing: s.ring, epoch: 1, random: makeRand(44) }));

    const ignored: string[] = [];
    const emptyView = await loadMergedManifest({ vaultId: VAULT, objectStore: s.store, verifier: s.verifier, logger: makeLogger(), getKeyRing: () => s.ring, allowedSigners: s.state.owners, onIgnoredManifest: (d) => ignored.push(d) });
    expect([emptyView.size, emptyView.lastOwnerSnapshotAt, ignored.sort()]).toEqual([0, null, [s.editor.deviceId, s.removedOwner.deviceId].sort()]);

    await s.store.put(updateKey(VAULT, s.editor.deviceId, 1), s.encBatch(s.editor, 1, [{ docId: 'doc-1', bytes: makeDoc(s.editor.mainPeer, 'Authentic').export({ mode: 'update' }) }], 45));
    const warnings: SyncWarning[] = [], own = s.mkPeer(s.owner, new Set(), (w) => warnings.push(w));
    expect(await own.fetcher.fetch('doc-1')).toBe(true);
    expect((await own.noteStore.get('doc-1')).getText('text').toString()).toBe('Authentic');
    expect(warnings.filter((w) => w.kind === 'ignored-manifest').map((w) => w.id).sort()).toEqual([`ignored-manifest:${s.editor.deviceId}`, `ignored-manifest:${s.removedOwner.deviceId}`].sort());

    s.clock.advance(5000);
    await s.store.put(manifestKey(VAULT, s.owner.deviceId, 1), encodeManifestEnvelope({ vaultId: VAULT, identity: s.owner, manifestNum: 1, manifest: { docs: { [VAULT_DOC_ID]: { snapshot: 'v', vv: {}, covered: {} } } }, createdAt: s.clock.now(), keyRing: s.ring, epoch: 1, random: makeRand(46) }));
    expect((await loadMergedManifest({ vaultId: VAULT, objectStore: s.store, verifier: s.verifier, logger: makeLogger(), getKeyRing: () => s.ring, allowedSigners: s.state.owners })).lastOwnerSnapshotAt).toBe(s.clock.now());
    await own.noteStore.close();
  });

  it('rejects tampered and pre-squatted snapshots in ContentFetcher and catchUpVault, and indexes from globalCovered', async () => {
    const s = makeSetup(50), d = makeDoc(s.owner.mainPeer, 'Real'), vDoc = new VaultModel(s.owner.mainPeer);
    vDoc.createFile('A.md', 'md', 'doc-t');
    const goodWire = encodeSnapshotEnvelope({ vaultId: VAULT, identity: s.owner, snapshotBytes: d.export({ mode: 'snapshot' }), createdAt: 10, keyRing: s.ring, epoch: 1, random: makeRand(51) });
    const squattedWire = encodeSnapshotEnvelope({ vaultId: VAULT, identity: s.editor, snapshotBytes: d.export({ mode: 'snapshot' }), createdAt: 10, keyRing: s.ring, epoch: 1, random: makeRand(52) });
    const vWire = encodeSnapshotEnvelope({ vaultId: VAULT, identity: s.owner, snapshotBytes: vDoc.export('snapshot'), createdAt: 10, keyRing: s.ring, epoch: 1, random: makeRand(53) });
    const goodHash = sha256Hex(goodWire), squattedHash = sha256Hex(squattedWire), vHash = sha256Hex(vWire);
    await s.store.put(snapshotKey(VAULT, 'doc-t', goodHash), goodWire);
    await s.store.put(snapshotKey(VAULT, 'doc-sq', squattedHash), squattedWire);
    await s.store.put(snapshotKey(VAULT, VAULT_DOC_ID, vHash), vWire);
    await s.store.put(manifestKey(VAULT, s.owner.deviceId, 1), encodeManifestEnvelope({
      vaultId: VAULT, identity: s.owner, manifestNum: 1, createdAt: 10, keyRing: s.ring, epoch: 1, random: makeRand(54),
      manifest: { docs: { [VAULT_DOC_ID]: { snapshot: vHash, vv: versionVectorToRecord(vDoc.version()), covered: { [s.editor.deviceId]: 2 } }, 'doc-t': { snapshot: goodHash, vv: versionVectorToRecord(d.version()), covered: { [s.editor.deviceId]: 1 } }, 'doc-sq': { snapshot: squattedHash, vv: versionVectorToRecord(d.version()), covered: { [s.editor.deviceId]: 1 } } } },
    }));
    const tampered = new Uint8Array(goodWire); tampered[tampered.length - 1] ^= 0xff;
    s.store.simulateOverwrite(snapshotKey(VAULT, 'doc-t', goodHash), tampered);

    const ed = s.mkPeer(s.editor);
    expect([await ed.fetcher.fetch('doc-t'), await ed.fetcher.fetch('doc-sq'), ed.fetched.size]).toEqual([false, false, 0]);

    await s.store.put(updateKey(VAULT, s.editor.deviceId, 2), s.encBatch(s.editor, 2, [{ docId: 'doc-t', bytes: makeDoc(s.editor.mainPeer, 'Tail').export({ mode: 'update' }) }], 55));
    const cuLocal = new InMemoryLocalStore(), cu = await catchUpVault({ vaultId: VAULT, myDeviceId: s.owner.deviceId, vault: new VaultModel(s.editor.mainPeer), objectStore: s.store, localStore: cuLocal, verifier: s.verifier, logger: makeLogger(), getKeyRing: () => s.ring, getMemberState: () => s.state });
    expect([cu.vaultSnapshotCount, (await cuLocal.get<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY))?.['doc-t']]).toEqual([1, [{ deviceId: s.editor.deviceId, seq: 2 }]]);

    const badVault = new Uint8Array(vWire); badVault[badVault.length - 1] ^= 0xff;
    s.store.simulateOverwrite(snapshotKey(VAULT, VAULT_DOC_ID, vHash), badVault);
    expect((await catchUpVault({ vaultId: VAULT, myDeviceId: s.owner.deviceId, vault: new VaultModel(s.editor.mainPeer), objectStore: s.store, localStore: new InMemoryLocalStore(), verifier: s.verifier, logger: makeLogger(), getKeyRing: () => s.ring, getMemberState: () => s.state })).vaultSnapshotCount).toBe(0);
    await ed.noteStore.close();
  });

  it('runs §13 divergence check silently on match and warns on mismatch in checkDivergence, ContentFetcher, and Poller', async () => {
    const s = makeSetup(60), doc = makeDoc(s.editor.mainPeer, 'ExactText'), vv = versionVectorToRecord(doc.version());
    const warns: SyncWarning[] = [], diagLogs: unknown[] = [], fetchWarns: SyncWarning[] = [], pollWarns: SyncWarning[] = [];
    const own = s.mkPeer(s.owner, new Set(), (w) => fetchWarns.push(w)); own.vault.createFile('Budget.md', 'md', 'doc-div');
    const matchView = new Map<string, ManifestDocEntry[]>([['doc-div', [{ snapshot: 's1', vv, covered: {}, textHash: textSha256Hex('ExactText') }]]]);
    const mismatchView = new Map<string, ManifestDocEntry[]>([['doc-div', [{ snapshot: 's1', vv, covered: {}, textHash: textSha256Hex('Different') }]]]);
    expect(checkDivergence({ docId: 'doc-div', doc, ownerView: matchView, vault: own.vault, logger: makeLogger(diagLogs), onWarning: (w) => warns.push(w), now: 1 })).toBeNull();
    expect(warns).toHaveLength(0);
    const w1 = checkDivergence({ docId: 'doc-div', doc, ownerView: mismatchView, vault: own.vault, logger: makeLogger(diagLogs), onWarning: (w) => warns.push(w), now: 2 });
    expect([w1?.kind, w1?.message.includes('Budget.md'), diagLogs.length]).toEqual(['divergence', true, 1]);

    const snapWire = encodeSnapshotEnvelope({ vaultId: VAULT, identity: s.owner, snapshotBytes: doc.export({ mode: 'snapshot' }), createdAt: 10, keyRing: s.ring, epoch: 1, random: makeRand(61) });
    const snapHash = sha256Hex(snapWire);
    await s.store.put(snapshotKey(VAULT, 'doc-div', snapHash), snapWire);
    await s.store.put(manifestKey(VAULT, s.owner.deviceId, 1), encodeManifestEnvelope({ vaultId: VAULT, identity: s.owner, manifestNum: 1, createdAt: 10, keyRing: s.ring, epoch: 1, random: makeRand(62), manifest: { docs: { [VAULT_DOC_ID]: { snapshot: 'v', vv: {}, covered: {} }, 'doc-div': { snapshot: snapHash, vv, covered: { [s.editor.deviceId]: 1 }, textHash: textSha256Hex('OwnerMismatch') } } } }));
    expect([await own.fetcher.fetch('doc-div'), fetchWarns.map((w) => w.kind)]).toEqual([true, ['divergence']]);

    const pollLocal = new InMemoryLocalStore(), pollNotes = new NoteStore({ localStore: pollLocal, mainPeer: s.owner.mainPeer, clock: s.clock }), plainStore = new InMemoryObjectStore({ now: () => s.clock.now() }), uBytes = doc.export({ mode: 'update' });
    await plainStore.put(updateKey(VAULT, s.editor.deviceId, 1), encodeEnvelope({ kind: 'batch', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion: '0.2.0', loroVersion: '1.21.1', encryption: 'data-key', epoch: 1, vaultId: VAULT, deviceId: s.editor.deviceId, publicKey: s.editor.publicKey, seq: 1, createdAt: 1001, parts: [{ docId: 'doc-div', offset: 0, length: uBytes.length }] }, uBytes, (b) => s.editor.sign(b)));
    const poller = new Poller({ vaultId: VAULT, deviceId: s.owner.deviceId, vault: own.vault, noteStore: pollNotes, objectStore: plainStore, localStore: pollLocal, platform: online, clock: s.clock, logger: makeLogger(), status: new BackupStatusObservable(), verifier: s.verifier, isFetched: () => true, getOwnerView: () => mismatchView, onWarning: (w) => pollWarns.push(w) });
    await poller.pollNow();
    expect(pollWarns.map((w) => w.kind)).toEqual(['divergence']);
    await own.noteStore.close(); await pollNotes.close();
  });
});
