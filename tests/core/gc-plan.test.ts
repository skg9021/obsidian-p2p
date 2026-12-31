import { encode as msgpackEncode } from '@msgpack/msgpack';
import { sha256 } from '@noble/hashes/sha256';
import { KeyRing, dataKey, sealPayload } from '../../src/core/members/crypto';
import type { MemberState } from '../../src/core/members/log';
import type { Clock, Logger, ObjectEntry, ObjectStore, PlatformEnv, Random, SecureStore } from '../../src/core/ports';
import { DeviceIdentity, loadOrCreate } from '../../src/core/sync/device-identity';
import type { SyncHaltedReason, SyncWarning } from '../../src/core/sync/diagnostics';
import { EnvelopeKind, FORMAT_VERSION, MIN_READER_VERSION, base32Encode, encodeEnvelope, gcLogKey, manifestKey, memberLogKey, secretKeyRingKey, snapshotKey, updateKey, vaultJsonKey } from '../../src/core/sync/envelope';
import { DAY_MS, DEFAULT_MAX_DELETES, MAX_GC_LIST_PAGES, OwnerGarbageCollector, OwnerGarbageCollectorOptions, OwnerView, assertDeletableKeys, computeGlobalCovered, planCleanup, readLatestOwnerGcLog } from '../../src/core/sync/gc';
import { Quarantine } from '../../src/core/sync/quarantine';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';

const VAULT = 'v1', NOW = 1_000 * DAY_MS;
const mkRand = (seed: number): Random => { let s = seed; return { bytes: (n) => Uint8Array.from({ length: n }, () => (s = (s * 31 + 17) & 0xff)) }; };
const mkSecure = (): SecureStore => { const m = new Map<string, string>(); return { get: (k) => m.get(k) ?? null, set: (k, v) => { m.set(k, v); }, delete: (k) => { m.delete(k); } }; };
const mkId = (seed: number): DeviceIdentity => loadOrCreate(mkSecure(), mkRand(seed));
const mkLog = (): Logger => ({ debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined });
const mkEntry = (key: string, ageMs: number, size = 100): ObjectEntry => ({ key, size, lastModified: NOW - ageMs });
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const mkRing = (epochs = [1, 2]): KeyRing => ({ vaultId: VAULT, secrets: epochs.map((epoch) => ({ epoch, secret: mkRand(epoch * 13).bytes(32) })) });
const mkEnv = (kind: EnvelopeKind, id: DeviceIdentity, ring: KeyRing, epoch: number, payload: unknown, createdAt = NOW): Uint8Array => encodeEnvelope(
  { kind, formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion: '0.2.0', loroVersion: '1.21.1', encryption: 'data-key', epoch, vaultId: VAULT, deviceId: id.deviceId, publicKey: id.publicKey, createdAt },
  (raw) => sealPayload(dataKey(VAULT, epoch, ring.secrets.find((s) => s.epoch === epoch)!.secret), msgpackEncode(payload, { ignoreUndefined: true }), raw, mkRand(epoch + 7)),
  (b) => id.sign(b),
);
const mkState = (owner: DeviceIdentity, editor: DeviceIdentity, removedDev: DeviceIdentity, epochHash: string, epochN = 2): MemberState => ({
  genesisHash: '00'.repeat(32),
  persons: new Map([['p1', { personId: 'p1', displayName: 'Alice', role: 'owner' }], ['p2', { personId: 'p2', displayName: 'Bob', role: 'editor' }], ['p3', { personId: 'p3', displayName: 'Eve', role: 'editor' }]]),
  knownDevices: new Map([[owner.deviceId, { deviceId: owner.deviceId, publicKey: owner.publicKey, deviceName: 'D', personId: 'p1' }], [editor.deviceId, { deviceId: editor.deviceId, publicKey: editor.publicKey, deviceName: 'P', personId: 'p2' }], [removedDev.deviceId, { deviceId: removedDev.deviceId, publicKey: removedDev.publicKey, deviceName: 'O', personId: 'p3' }]]),
  activeDevices: new Set([owner.deviceId, editor.deviceId]), owners: new Set([owner.deviceId]),
  removed: { [removedDev.deviceId]: { cutoff: 4, removalEpoch: 1 } }, epoch: { n: epochN, recipients: [owner.deviceId, editor.deviceId], entryHash: epochHash },
});

describe('computeGlobalCovered & planCleanup (§9, Items 31 & 35)', () => {
  const owner = mkId(1), editor = mkId(2), removedDev = mkId(3), rogue = mkId(4);
  const epochDigest = sha256(new Uint8Array([1, 2, 3, 4])), state = mkState(owner, editor, removedDev, hex(epochDigest), 2), hash16 = base32Encode(epochDigest).slice(0, 16);

  it('computes globalCovered as per-device min across docs and 0 when omitted', () => {
    expect(computeGlobalCovered(new Map())).toEqual({});
    expect(computeGlobalCovered(new Map([['vault', [{ covered: { a: 10, b: 5, c: 3 } }]], ['n1', [{ covered: { a: 7, b: 9 } }, { covered: { a: 6, b: 8 } }]]]))).toEqual({ a: 6, b: 5, c: 0 });
    expect(computeGlobalCovered(new Map([['vault', { entries: [{ snapshot: 'h1', covered: { a: 4 } }], covered: { a: 4, b: 2 } }], ['n1', { entries: [{ snapshot: 'h2', covered: { a: 9 } }], covered: { a: 9 } }]]))).toEqual({ a: 4, b: 0 });
  });

  it('enforces every §9 table row, 24h floor, active/removed/junk updates, snapshots, manifests, epochs, join-requests, and protected prefixes', () => {
    const ownerView: OwnerView = new Map([['vault', [{ snapshot: 'sv1', covered: { [owner.deviceId]: 5, [removedDev.deviceId]: 2 } }]], ['n1', [{ snapshot: 'sn1', covered: { [owner.deviceId]: 3, [removedDev.deviceId]: 2 } }]]]);
    const refSnaps = new Set<string>([snapshotKey(VAULT, 'n1', 'sref')]);
    const listing: ObjectEntry[] = [
      mkEntry(updateKey(VAULT, owner.deviceId, 3), 181 * DAY_MS, 50), mkEntry(updateKey(VAULT, owner.deviceId, 4), 181 * DAY_MS, 50), mkEntry(updateKey(VAULT, owner.deviceId, 2), 100 * DAY_MS, 50),
      mkEntry(updateKey(VAULT, removedDev.deviceId, 2), 181 * DAY_MS, 60), mkEntry(updateKey(VAULT, removedDev.deviceId, 5), 181 * DAY_MS, 60), mkEntry(updateKey(VAULT, removedDev.deviceId, 7), 181 * DAY_MS, 70),
      mkEntry(updateKey(VAULT, removedDev.deviceId, 8), 50 * DAY_MS, 70), mkEntry(updateKey(VAULT, rogue.deviceId, 1), 181 * DAY_MS, 80), mkEntry(updateKey(VAULT, rogue.deviceId, 2), 10 * DAY_MS, 80),
      mkEntry(snapshotKey(VAULT, 'n1', 'sn1'), 2 * DAY_MS, 100), mkEntry(snapshotKey(VAULT, 'n1', 'sref'), 2 * DAY_MS, 100), mkEntry(snapshotKey(VAULT, 'n1', 'sorphan'), 2 * DAY_MS, 110), mkEntry(snapshotKey(VAULT, 'n1', 'sfresh'), DAY_MS - 1, 110),
      ...Array.from({ length: 12 }, (_, i) => mkEntry(manifestKey(VAULT, owner.deviceId, i + 1), 2 * DAY_MS, 20)),
      mkEntry(manifestKey(VAULT, editor.deviceId, 1), 2 * DAY_MS, 25), mkEntry(manifestKey(VAULT, editor.deviceId, 2), 12 * 3600_000, 25),
      mkEntry(memberLogKey(VAULT, 1, hash16), 31 * DAY_MS, 40), mkEntry(secretKeyRingKey(VAULT, 1, owner.deviceId), 2 * DAY_MS, 30), mkEntry(secretKeyRingKey(VAULT, 1, editor.deviceId), 1000, 30), mkEntry(secretKeyRingKey(VAULT, 2, owner.deviceId), 31 * DAY_MS, 30),
      mkEntry(`${VAULT}/join-requests/inv1/grant/${owner.deviceId}`, 8 * DAY_MS, 15), mkEntry(`${VAULT}/join-requests/inv2/request`, 6 * DAY_MS, 15),
      mkEntry(`${VAULT}/blobs/aa`, 500 * DAY_MS, 500), mkEntry(gcLogKey(VAULT, NOW - 500 * DAY_MS, owner.deviceId), 500 * DAY_MS, 45), mkEntry(vaultJsonKey(VAULT), 500 * DAY_MS, 35),
    ];
    const plan = planCleanup(listing, ownerView, refSnaps, state, { [removedDev.deviceId]: 6 }, NOW, { gcGraceDays: 180 });
    expect(new Set(plan.candidates.map((c) => c.key))).toEqual(new Set([
      updateKey(VAULT, owner.deviceId, 3), updateKey(VAULT, removedDev.deviceId, 2), updateKey(VAULT, removedDev.deviceId, 7), updateKey(VAULT, rogue.deviceId, 1),
      snapshotKey(VAULT, 'n1', 'sorphan'), manifestKey(VAULT, owner.deviceId, 1), manifestKey(VAULT, owner.deviceId, 2), manifestKey(VAULT, editor.deviceId, 1),
      secretKeyRingKey(VAULT, 1, owner.deviceId), `${VAULT}/join-requests/inv1/grant/${owner.deviceId}`,
    ]));
    expect(plan.deletedCountsByPrefix).toEqual({ 'updates/': 4, 'snapshots/docs/': 1, 'snapshots/manifest/': 3, 'keys/secret/': 1, 'join-requests/': 1 });
    expect(plan.deletedBytes).toBe(480);
    expect(plan.usage).toEqual({ objects: listing.length, bytes: listing.reduce((s, e) => s + e.size, 0) });

    expect(planCleanup([mkEntry(secretKeyRingKey(VAULT, 1, owner.deviceId), 40 * DAY_MS)], ownerView, refSnaps, state, {}, NOW, { gcGraceDays: 0 }).candidates).toEqual([]);
    expect(planCleanup([mkEntry(memberLogKey(VAULT, 1, hash16), 29 * DAY_MS), mkEntry(secretKeyRingKey(VAULT, 1, owner.deviceId), 40 * DAY_MS)], ownerView, refSnaps, state, {}, NOW, { gcGraceDays: 0 }).candidates).toEqual([]);
    expect(planCleanup([mkEntry(updateKey(VAULT, rogue.deviceId, 9), DAY_MS - 1)], ownerView, refSnaps, state, {}, NOW, { gcGraceDays: 0 }).candidates).toEqual([]);
  });

  it('caps candidates at 5,000 by default and throws on any protected prefix including blobs/', () => {
    const junk = Array.from({ length: DEFAULT_MAX_DELETES + 12 }, (_, i) => mkEntry(updateKey(VAULT, rogue.deviceId, i + 1), 200 * DAY_MS, 10));
    const plan = planCleanup(junk, new Map(), new Set(), state, {}, NOW, { gcGraceDays: 180 });
    expect(plan.candidates).toHaveLength(DEFAULT_MAX_DELETES);
    expect(plan.deletedBytes).toBe(DEFAULT_MAX_DELETES * 10);
    expect(plan.usage).toEqual({ objects: DEFAULT_MAX_DELETES + 12, bytes: (DEFAULT_MAX_DELETES + 12) * 10 });
    for (const k of [`${VAULT}/blobs/abc`, `${VAULT}/members/log/000000000000-aaaaaaaaaaaaaaaa`, `${VAULT}/gc-log/0000000000001-a`, vaultJsonKey(VAULT)]) {
      expect(() => assertDeletableKeys([k])).toThrow(/protected/i);
    }
  });
});

describe('OwnerGarbageCollector.runCleanup() & stop()', () => {
  const owner = mkId(11), editor = mkId(12), removedDev = mkId(13), rogue = mkId(14), ring = mkRing([1, 2]);
  const state = mkState(owner, editor, removedDev, 'ab'.repeat(32), 2);
  const baseView: OwnerView = new Map([['vault', [{ snapshot: 'sv1', covered: { [owner.deviceId]: 1 } }]]]);

  function setup(overrides: Partial<OwnerGarbageCollectorOptions> = {}, initNow = NOW) {
    let curNow = initNow;
    const clock: Clock = { now: () => curNow, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    const objectStore = overrides.objectStore ?? new InMemoryObjectStore({ now: () => curNow }), localStore = new InMemoryLocalStore(), quarantine = new Quarantine(localStore);
    const warnings: SyncWarning[] = [], halted: SyncHaltedReason[] = [], platform: PlatformEnv = { isOnline: () => true, isWifiOrDesktop: () => true };
    const gc = new OwnerGarbageCollector({
      vaultId: VAULT, identity: owner, objectStore, localStore, platform, clock, logger: mkLog(), quarantine,
      getMemberState: () => state, getOwnerView: () => baseView, getKeyRing: () => ring,
      onWarning: (w) => warnings.push(w), onSyncHalted: (r) => halted.push(r), ...overrides,
    });
    return { gc, objectStore, localStore, quarantine, warnings, halted, setNow: (t: number) => { curNow = t; } };
  }

  it('checks preconditions, owner vs forged gc-log cadence, daily >=75% quota, manifest read/re-read, gc-log-before-delete, and quarantine.drop', async () => {
    expect((await setup({ identity: editor }).gc.runCleanup()).reason).toBe('not-owner');
    expect((await setup({ isForeground: () => false }).gc.runCleanup()).reason).toBe('background');
    expect((await setup({ platform: { isOnline: () => true, isWifiOrDesktop: () => false } }).gc.runCleanup()).reason).toBe('network');
    expect((await setup({ getOwnerView: () => null }).gc.runCleanup()).reason).toBe('no-owner-view');

    const s = setup({ storageQuotaGb: 1, gcIntervalDays: 7 }), hiPayload = { deletedCountsByPrefix: {}, deletedBytes: 0, usage: { bytes: 800_000_000, objects: 1 } };
    s.setNow(NOW - DAY_MS);
    await s.objectStore.put(gcLogKey(VAULT, NOW - DAY_MS, editor.deviceId), mkEnv('gc-log', editor, ring, 2, hiPayload, NOW - DAY_MS));
    await s.objectStore.put(gcLogKey(VAULT, NOW - DAY_MS + 1, owner.deviceId), mkEnv('gc-log', editor, ring, 2, hiPayload, NOW - DAY_MS));
    s.setNow(NOW - 200 * DAY_MS);
    const oldJunk = updateKey(VAULT, rogue.deviceId, 1);
    await s.objectStore.put(oldJunk, new Uint8Array(12));
    await s.quarantine.add({ key: oldJunk, deviceId: rogue.deviceId, seq: 1, reason: 'unknown-device', firstSeenAt: NOW - 200 * DAY_MS });
    const snapKept = snapshotKey(VAULT, 'n1', 'snapKept'), snapA = snapshotKey(VAULT, 'n1', 'snapA'), snapB = snapshotKey(VAULT, 'n1', 'snapB');
    s.setNow(NOW - 3 * DAY_MS);
    await s.objectStore.put(manifestKey(VAULT, owner.deviceId, 1), mkEnv('manifest', owner, ring, 2, { docs: { n1: { snapshot: 'snapKept', vv: {}, covered: {} } } }, NOW - 3 * DAY_MS));
    await s.objectStore.put(snapKept, new Uint8Array(20)); await s.objectStore.put(snapA, new Uint8Array(20)); await s.objectStore.put(snapB, new Uint8Array(20));
    s.setNow(NOW);

    const events: string[] = [], raw = s.objectStore as InMemoryObjectStore;
    let injected = false;
    const spyStore: ObjectStore = {
      put: async (k, b, o) => { if (k.includes('/gc-log/')) events.push('gc-log'); return raw.put(k, b, o); },
      get: (k) => raw.get(k), head: (k) => raw.head(k), getBucketMetadata: (p) => raw.getBucketMetadata(p),
      delete: async (ks) => { events.push(`delete:${ks.length}`); return raw.delete(ks); },
      list: async (p, o) => {
        if (!injected && p === `${VAULT}/snapshots/manifest/${owner.deviceId}/`) {
          injected = true;
          await raw.put(manifestKey(VAULT, owner.deviceId, 2), mkEnv('manifest', owner, ring, 2, { docs: { n1: { snapshot: 'snapA', vv: {}, covered: {} } } }, NOW));
        }
        return raw.list(p, o);
      },
    };
    const r = await setup({ objectStore: spyStore, localStore: s.localStore, quarantine: s.quarantine }).gc.runCleanup();
    expect(r.ran).toBe(true); expect(events).toEqual(['gc-log', 'delete:2']);
    expect(new Set(r.deletedKeys)).toEqual(new Set([oldJunk, snapB]));
    expect(await raw.head(snapKept)).toBe(true); expect(await raw.head(snapA)).toBe(true); expect(s.quarantine.list()).toEqual([]);

    const s2 = setup({ storageQuotaGb: 1, gcIntervalDays: 7 }); s2.setNow(NOW - 2 * DAY_MS);
    await s2.objectStore.put(gcLogKey(VAULT, NOW - 2 * DAY_MS, owner.deviceId), mkEnv('gc-log', owner, ring, 2, { deletedCountsByPrefix: {}, deletedBytes: 0, usage: { bytes: 100, objects: 1 } }, NOW - 2 * DAY_MS));
    s2.setNow(NOW); expect((await s2.gc.runCleanup()).reason).toBe('cadence');

    const s3 = setup({ storageQuotaGb: 1, gcIntervalDays: 7 }); s3.setNow(NOW - 2 * DAY_MS);
    await s3.objectStore.put(gcLogKey(VAULT, NOW - 2 * DAY_MS, owner.deviceId), mkEnv('gc-log', owner, ring, 2, hiPayload, NOW - 2 * DAY_MS));
    s3.setNow(NOW); expect((await s3.gc.runCleanup()).ran).toBe(true);
    expect(await readLatestOwnerGcLog({ vaultId: VAULT, objectStore: s3.objectStore, localStore: s3.localStore, memberState: state, keyRing: ring })).not.toBeNull();
  });

  it('enforces 100-page cap, 1,000-key delete chunks, protected-prefix throw, 403 halt, and stop()', async () => {
    let listCalls = 0;
    const cappedStore: ObjectStore = {
      put: async () => 'created', get: async () => null, head: async () => false, delete: async (ks) => ({ deleted: ks, failed: [] }),
      getBucketMetadata: async () => ({ versioning: 'enabled', lifecycle: 'configured', hiddenVersionDays: 30 }),
      list: async (p) => p.includes('/gc-log/') ? { entries: [], prefixes: [], truncated: false } : { entries: [mkEntry(`${VAULT}/blobs/b${String(++listCalls).padStart(4, '0')}`, 10 * DAY_MS, 5)], prefixes: [], truncated: true },
    };
    const cap = setup({ objectStore: cappedStore });
    expect((await cap.gc.runCleanup()).usageTruncated).toBe(true); expect(listCalls).toBe(MAX_GC_LIST_PAGES);
    expect(cap.warnings.some((w) => w.kind === 'storage-quota')).toBe(true);

    const chunks: number[] = [], bigStore = new InMemoryObjectStore({ now: () => NOW - 200 * DAY_MS });
    for (let i = 1; i <= 1_050; i++) await bigStore.put(updateKey(VAULT, rogue.deviceId, i), new Uint8Array(1));
    const origDel = bigStore.delete.bind(bigStore);
    bigStore.delete = async (ks) => { chunks.push(ks.length); return origDel(ks); };
    expect((await setup({ objectStore: bigStore }).gc.runCleanup()).deletedKeys).toHaveLength(1_050); expect(chunks).toEqual([1000, 50]);

    const delSpy = jest.fn(async (ks: string[]) => ({ deleted: ks, failed: [] })), protStore = new InMemoryObjectStore({ now: () => NOW });
    protStore.delete = delSpy;
    const prot = setup({ objectStore: protStore, planFn: () => ({ candidates: [{ key: `${VAULT}/blobs/deadbeef`, reason: 'bug' }], deletedCountsByPrefix: {}, deletedBytes: 0, usage: { bytes: 0, objects: 0 } }) });
    await expect(prot.gc.runCleanup()).rejects.toThrow(/protected/i); expect(delSpy).not.toHaveBeenCalled();

    const deniedStore = new InMemoryObjectStore({ now: () => NOW - 200 * DAY_MS });
    await deniedStore.put(updateKey(VAULT, rogue.deviceId, 1), new Uint8Array(4)); deniedStore.failNext('delete', 1, 403);
    const denied = setup({ objectStore: deniedStore });
    await denied.gc.runCleanup(); expect(denied.halted).toEqual(['auth-denied']);

    const stopped = setup(); stopped.gc.stop();
    expect((await stopped.gc.runCleanup()).reason).toBe('stopped');
  });
});
