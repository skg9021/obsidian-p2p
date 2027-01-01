import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';
import { KeyRing, dataKey, openPayload, sealPayload } from '../members/crypto';
import type { MemberState } from '../members/log';
import { Clock, LocalStore, Logger, ObjectEntry, ObjectStore, ObjectStoreError, PlatformEnv, Random } from '../ports';
import type { ManifestDocEntry, ManifestPayload } from './compactor';
import type { DeviceIdentity } from './device-identity';
import type { SyncHaltedReason, SyncWarning } from './diagnostics';
import { EnvelopeHeader, EnvelopeKind, FORMAT_VERSION, MIN_READER_VERSION, base32Encode, decodeEnvelope, encodeEnvelope, gcLogKey, snapshotKey, verifyEnvelope } from './envelope';
import type { Quarantine } from './quarantine';
import { compareLex, listAllKeys, putCreateOnly } from './store-utils';

export const DAY_MS = 24 * 60 * 60 * 1000, MIN_DELETE_AGE_MS = DAY_MS, DEFAULT_GC_GRACE_DAYS = 180, DEFAULT_GC_INTERVAL_DAYS = 7;
export const DEFAULT_STORAGE_QUOTA_GB = 10, DEFAULT_MAX_DELETES = 5_000, MAX_GC_LIST_PAGES = 100, GC_DELETE_CHUNK_SIZE = 1_000;
export const OWNER_MANIFEST_KEEP_COUNT = 10, EPOCH_GRACE_DAYS = 30, JOIN_REQUEST_GRACE_DAYS = 7, STORAGE_WARNING_RATIO = 0.75;
export const META_GC_LOG_CURSOR_KEY = 'gc:lastLogKey', META_LAST_GC_LOG_KEY = 'gc:lastOwnerLog';

const PAGE_SIZE = 1_000, REL_PFX = ['updates/', 'snapshots/', 'keys/', 'join-requests/', 'blobs/', 'members/', 'gc-log/'];
const UPDATE_RE = /^updates\/([^/]+)\/(\d+)$/, SNAP_RE = /^snapshots\/docs\/([^/]+)\/([^/]+)$/, MANIFEST_RE = /^snapshots\/manifest\/([^/]+)\/(\d+)$/;
const SECRET_RE = /^keys\/secret\/(\d+)\/.+$/, JOIN_RE = /^join-requests\/[^/]+\/.+$/, MLOG_RE = /^members\/log\/\d+-([a-z2-7]{16})$/, GCLOG_RE = /^gc-log\/(\d{13})-([^/]+)$/;

export interface OwnerViewDocEntry { snapshot?: string; covered: Record<string, number>; }
export type OwnerViewDoc = ReadonlyArray<OwnerViewDocEntry> | { readonly entries: ReadonlyArray<OwnerViewDocEntry>; readonly covered: Record<string, number> };
export type OwnerView = ReadonlyMap<string, OwnerViewDoc>;
export interface CleanupCandidate { key: string; reason: string; }
export interface CleanupPlanOptions { gcGraceDays: number; maxDeletes?: number; }
export interface CleanupPlan { candidates: CleanupCandidate[]; deletedCountsByPrefix: Record<string, number>; deletedBytes: number; usage: { bytes: number; objects: number }; }
export interface GcLogPayload { deletedCountsByPrefix: Record<string, number>; deletedBytes: number; usage: { bytes: number; objects: number }; usageTruncated?: boolean; }
export interface VerifiedGcLogEntry { key: string; ownerDeviceId: string; at: number; payload: GcLogPayload; }
export interface CleanupRunResult {
  ran: boolean; reason?: string; gcLogKey?: string; deletedKeys: string[]; failedKeys: Array<{ key: string; status?: number }>;
  plan?: CleanupPlan; usageTruncated?: boolean; latestGcLog?: VerifiedGcLogEntry | null;
}
export interface OwnerGarbageCollectorOptions {
  vaultId: string; identity: Pick<DeviceIdentity, 'deviceId' | 'publicKey' | 'sign'>; objectStore: ObjectStore; localStore: LocalStore;
  platform: PlatformEnv; clock: Clock; logger: Logger; quarantine: Pick<Quarantine, 'drop'>;
  getMemberState: () => MemberState | null; getOwnerView: () => OwnerView | null; getKeyRing: () => KeyRing | null;
  getAdoptedCutoffs?: () => Record<string, number>; isMemberLogLoaded?: () => boolean; isForeground?: () => boolean;
  random?: Random; gcGraceDays?: number; gcIntervalDays?: number; storageQuotaGb?: number; maxDeletes?: number;
  maxListPages?: number; listPageSize?: number; pluginVersion?: string; loroVersion?: string;
  onWarning?: (warning: SyncWarning) => void; onSyncHalted?: (reason: SyncHaltedReason) => void; onGcLog?: (entry: VerifiedGcLogEntry) => void;
  planFn?: typeof planCleanup;
}

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const toRel = (k: string): string => (k === 'vault.json' || REL_PFX.some((p) => k.startsWith(p))) ? k : (k.indexOf('/') > 0 ? k.slice(k.indexOf('/') + 1) : k);
const hexToBytes = (h: string): Uint8Array | null => (!h || h.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(h)) ? null : Uint8Array.from({ length: h.length / 2 }, (_, i) => Number.parseInt(h.slice(i * 2, i * 2 + 2), 16));
const prefixBucket = (r: string): string => r.startsWith('updates/') ? 'updates/' : r.startsWith('snapshots/docs/') ? 'snapshots/docs/' : r.startsWith('snapshots/manifest/') ? 'snapshots/manifest/' : r.startsWith('keys/secret/') ? 'keys/secret/' : r.startsWith('join-requests/') ? 'join-requests/' : 'other/';

export const isProtectedKey = (key: string): boolean => {
  const r = toRel(key);
  return r === 'vault.json' || r === 'blobs' || r.startsWith('blobs/') || r === 'members/log' || r.startsWith('members/log/') || r === 'gc-log' || r.startsWith('gc-log/');
};
export function assertDeletableKeys(keys: readonly string[]): void {
  for (const key of keys) if (isProtectedKey(key)) throw new Error(`Refusing to delete protected object: ${key}`);
}
function groupOwnerManifests(entries: readonly ObjectEntry[], owners: ReadonlySet<string>): Map<string, Array<{ key: string; n: number }>> {
  const map = new Map<string, Array<{ key: string; n: number }>>();
  for (const e of entries) {
    const m = MANIFEST_RE.exec(toRel(e.key)), n = m && owners.has(m[1]) ? Number.parseInt(m[2], 10) : NaN;
    if (m && Number.isSafeInteger(n)) { const a = map.get(m[1]) ?? []; a.push({ key: e.key, n }); map.set(m[1], a); }
  }
  for (const list of map.values()) list.sort((a, b) => b.n - a.n || compareLex(b.key, a.key));
  return map;
}
function summarize(candidates: readonly CleanupCandidate[], sizeOf: (key: string) => number) {
  const deletedCountsByPrefix: Record<string, number> = {};
  let deletedBytes = 0;
  for (const c of candidates) { const p = prefixBucket(toRel(c.key)); deletedCountsByPrefix[p] = (deletedCountsByPrefix[p] ?? 0) + 1; deletedBytes += Math.max(0, sizeOf(c.key)); }
  return { deletedCountsByPrefix, deletedBytes };
}
function openVerified(wire: Uint8Array, kind: EnvelopeKind, vaultId: string, deviceId: string, keyRing: KeyRing): Uint8Array | 'no-key' | null {
  try {
    const dec = decodeEnvelope(wire);
    if (verifyEnvelope(dec, { expectedKind: kind, expectedVaultId: vaultId, expectedDeviceId: deviceId }) !== 'ok' || dec.header.epoch === undefined) return null;
    const opened = openPayload(keyRing, dec.header.epoch, dec.payload, dec.headerBytes);
    return 'reason' in opened ? (opened.reason === 'no-key' ? 'no-key' : null) : opened.plaintext;
  } catch { return null; }
}
async function listEntriesCapped(
  store: ObjectStore, prefix: string, maxPages: number, pageSize: number, initialStartAfter?: string, isStopped?: () => boolean,
): Promise<{ byKey: Map<string, ObjectEntry>; truncated: boolean; stopped: boolean }> {
  const byKey = new Map<string, ObjectEntry>();
  let startAfter = initialStartAfter, truncated = false;
  for (let pages = 0; pages < maxPages; pages++) {
    if (isStopped?.()) return { byKey, truncated: false, stopped: true };
    const page = await store.list(prefix, { startAfter, max: pageSize });
    let maxKey: string | undefined;
    for (const e of page.entries) {
      if (initialStartAfter !== undefined && e.key <= initialStartAfter) continue;
      const p = byKey.get(e.key);
      if (!p || e.lastModified > p.lastModified) byKey.set(e.key, e);
      if (maxKey === undefined || e.key > maxKey) maxKey = e.key;
    }
    if (!page.truncated || maxKey === undefined || maxKey === startAfter) break;
    startAfter = maxKey;
    if (pages + 1 >= maxPages) truncated = true;
  }
  return { byKey, truncated, stopped: false };
}

/** Minimum `covered[d]` across all docs in `ownerView` (`0` if any doc omits `d`). */
export function computeGlobalCovered(ownerView: OwnerView): Record<string, number> {
  if (ownerView.size === 0) return {};
  const docs: Array<Record<string, number>> = [], devices = new Set<string>();
  for (const rawDoc of ownerView.values()) {
    const covs = Array.isArray(rawDoc) ? (rawDoc.length === 0 ? [{}] : rawDoc.map((e) => e.covered)) : [(rawDoc as { covered: Record<string, number> }).covered];
    for (const cov of covs) { docs.push(cov); for (const d of Object.keys(cov)) devices.add(d); }
  }
  const out: Record<string, number> = {};
  for (const d of devices) {
    let minVal = Infinity;
    for (const cov of docs) { const r = cov[d], v = typeof r === 'number' && Number.isFinite(r) && r > 0 ? Math.floor(r) : 0; if (v < minVal) minVal = v; }
    out[d] = Number.isFinite(minVal) ? minVal : 0;
  }
  return out;
}

/** Pure §9 cleanup planner: computes deletable candidates, prefix counts, bytes, and total usage. */
export function planCleanup(
  listing: ObjectEntry[], ownerView: OwnerView, referencedSnapshots: ReadonlySet<string>,
  memberState: MemberState, adoptedCutoffs: Record<string, number>, now: number, opts: CleanupPlanOptions,
): CleanupPlan {
  const byKey = new Map<string, ObjectEntry>();
  for (const e of listing) { const prev = byKey.get(e.key); if (!prev || e.lastModified > prev.lastModified) byKey.set(e.key, e); }
  const entries = Array.from(byKey.values()).sort((a, b) => compareLex(a.key, b.key));
  const usage = { bytes: entries.reduce((sum, e) => sum + Math.max(0, e.size), 0), objects: entries.length };
  const globalCovered = computeGlobalCovered(ownerView), ownerViewSnaps = new Set<string>(), keptManifests = new Set<string>();
  for (const [docId, doc] of ownerView.entries()) {
    const list: ReadonlyArray<OwnerViewDocEntry> = Array.isArray(doc) ? doc : (doc as { entries: ReadonlyArray<OwnerViewDocEntry> }).entries;
    for (const e of list) if (typeof e.snapshot === 'string' && e.snapshot) ownerViewSnaps.add(`${docId}/${e.snapshot}`);
  }
  for (const list of groupOwnerManifests(entries, memberState.owners).values()) for (const x of list.slice(0, OWNER_MANIFEST_KEEP_COUNT)) keptManifests.add(x.key);
  const epochBytes = hexToBytes(memberState.epoch.entryHash), targetHash16 = epochBytes ? base32Encode(epochBytes).slice(0, 16) : null;
  let epochLastMod: number | null = null;
  if (targetHash16) for (const e of entries) { const ml = MLOG_RE.exec(toRel(e.key)); if (ml && ml[1] === targetHash16) epochLastMod = epochLastMod === null ? e.lastModified : Math.max(epochLastMod, e.lastModified); }

  const graceMs = Math.max(0, opts.gcGraceDays) * DAY_MS, maxDeletes = Math.max(0, Math.floor(opts.maxDeletes ?? DEFAULT_MAX_DELETES));
  const canDropEpochs = epochLastMod !== null && now - epochLastMod >= EPOCH_GRACE_DAYS * DAY_MS;
  const candidates: CleanupCandidate[] = [];
  for (const e of entries) {
    if (candidates.length >= maxDeletes) break;
    const ageMs = now - e.lastModified;
    if (isProtectedKey(e.key) || ageMs < MIN_DELETE_AGE_MS) continue;
    const rel = toRel(e.key), um = UPDATE_RE.exec(rel), sm = um ? null : SNAP_RE.exec(rel);
    const mm = um || sm ? null : MANIFEST_RE.exec(rel), km = um || sm || mm ? null : SECRET_RE.exec(rel);
    let reason: string | null = null;
    if (um) {
      const dev = um[1], seq = Number.parseInt(um[2], 10);
      if (Number.isSafeInteger(seq) && ageMs >= graceMs) {
        if (!memberState.knownDevices.has(dev)) reason = 'non-member-update';
        else {
          const rem = memberState.removed[dev], cutoff = rem ? Math.max(rem.cutoff, adoptedCutoffs[dev] ?? 0) : null;
          if (cutoff !== null && seq > cutoff) reason = 'post-cutoff-update';
          else if ((globalCovered[dev] ?? 0) > 0 && seq <= (globalCovered[dev] ?? 0)) reason = 'covered-update';
        }
      }
    } else if (sm) {
      const pair = `${sm[1]}/${sm[2]}`;
      if (!ownerViewSnaps.has(pair) && !referencedSnapshots.has(e.key) && !referencedSnapshots.has(rel) && !referencedSnapshots.has(pair) && !referencedSnapshots.has(sm[2])) reason = 'unreferenced-snapshot';
    } else if (mm) reason = !memberState.owners.has(mm[1]) ? 'non-owner-manifest' : !keptManifests.has(e.key) ? 'superseded-manifest' : null;
    else if (km) { const n = Number.parseInt(km[1], 10); if (Number.isSafeInteger(n) && n < memberState.epoch.n && canDropEpochs) reason = 'superseded-epoch-key'; }
    else if (JOIN_RE.test(rel) && ageMs >= JOIN_REQUEST_GRACE_DAYS * DAY_MS) reason = 'expired-join-request';
    if (reason) candidates.push({ key: e.key, reason });
  }
  return { candidates, ...summarize(candidates, (k) => byKey.get(k)?.size ?? 0), usage };
}

function decodeGcLogPayload(bytes: Uint8Array): GcLogPayload | null {
  try {
    const raw = msgpackDecode(bytes);
    if (!isRec(raw) || !isRec(raw.deletedCountsByPrefix) || !isRec(raw.usage) || typeof raw.deletedBytes !== 'number' || !Number.isFinite(raw.deletedBytes) || raw.deletedBytes < 0 || typeof raw.usage.bytes !== 'number' || typeof raw.usage.objects !== 'number') return null;
    const deletedCountsByPrefix: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.deletedCountsByPrefix)) { if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null; deletedCountsByPrefix[k] = v; }
    return { deletedCountsByPrefix, deletedBytes: raw.deletedBytes, usage: { bytes: raw.usage.bytes, objects: raw.usage.objects }, ...(raw.usageTruncated === true ? { usageTruncated: true } : {}) };
  } catch { return null; }
}

/** Reads newest verified current-owner `gc-log/` entry incrementally from `LocalStore` cursor. */
export async function readLatestOwnerGcLog(opts: {
  vaultId: string; objectStore: ObjectStore; localStore: LocalStore; memberState: MemberState; keyRing: KeyRing;
}): Promise<VerifiedGcLogEntry | null> {
  const cached = await opts.localStore.get<VerifiedGcLogEntry>('meta', META_LAST_GC_LOG_KEY);
  const validCached = cached && opts.memberState.owners.has(cached.ownerDeviceId) ? cached : null;
  const cursor = validCached ? await opts.localStore.get<string>('meta', META_GC_LOG_CURSOR_KEY) : undefined;
  const { byKey } = await listEntriesCapped(opts.objectStore, `${opts.vaultId}/gc-log/`, Number.MAX_SAFE_INTEGER, PAGE_SIZE, cursor);
  const entries = Array.from(byKey.values()).sort((a, b) => compareLex(a.key, b.key));
  let newest: VerifiedGcLogEntry | null = validCached;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i], m = GCLOG_RE.exec(toRel(e.key));
    if (!m || !opts.memberState.owners.has(m[2])) continue;
    const wire = await opts.objectStore.get(e.key), plain = wire ? openVerified(wire, 'gc-log', opts.vaultId, m[2], opts.keyRing) : null;
    const payload = plain && plain !== 'no-key' ? decodeGcLogPayload(plain) : null;
    if (!payload) continue;
    const at = e.lastModified > 0 ? e.lastModified : Number.parseInt(m[1], 10);
    if (!newest || at >= newest.at) newest = { key: e.key, ownerDeviceId: m[2], at, payload };
    break;
  }
  if (newest && newest !== validCached) {
    await opts.localStore.put('meta', META_GC_LOG_CURSOR_KEY, newest.key);
    await opts.localStore.put('meta', META_LAST_GC_LOG_KEY, newest);
  }
  return newest;
}

/** Owner-only weekly garbage collector (§9, Item 31). */
export class OwnerGarbageCollector {
  private readonly putState: { conditionalPut?: boolean } = {};
  private stopped = false;
  private inFlight: Promise<CleanupRunResult> | null = null;
  constructor(private readonly opts: OwnerGarbageCollectorOptions) {}
  stop(): void { this.stopped = true; }
  runCleanup(): Promise<CleanupRunResult> { return this.inFlight ?? (this.inFlight = this.executeCleanup().finally(() => { this.inFlight = null; })); }
  private async readManifestRefs(keys: readonly string[], ownerId: string, keyRing: KeyRing, out: Set<string>): Promise<'ok' | 'stopped' | 'no-key'> {
    for (const key of keys) {
      if (this.stopped) return 'stopped';
      const wire = await this.opts.objectStore.get(key), plain = wire ? openVerified(wire, 'manifest', this.opts.vaultId, ownerId, keyRing) : null;
      if (plain === 'no-key') return 'no-key';
      if (!plain) continue;
      try {
        const raw = msgpackDecode(plain);
        if (isRec(raw) && isRec(raw.docs)) for (const [docId, val] of Object.entries((raw as unknown as ManifestPayload).docs)) {
          const entry = val as Partial<ManifestDocEntry> | undefined;
          if (entry && typeof entry.snapshot === 'string' && entry.snapshot) out.add(snapshotKey(this.opts.vaultId, docId, entry.snapshot));
        }
      } catch { continue; }
    }
    return 'ok';
  }
  private async executeCleanup(): Promise<CleanupRunResult> {
    const { vaultId, identity, objectStore, localStore, platform, clock, logger, quarantine } = this.opts;
    const empty = (reason: string, extra?: Partial<CleanupRunResult>): CleanupRunResult => ({ ran: false, reason, deletedKeys: [], failedKeys: [], ...extra });
    const memberState = this.opts.getMemberState(), ownerView = this.opts.getOwnerView(), keyRing = this.opts.getKeyRing();
    if (this.stopped) return empty('stopped');
    if (this.opts.isForeground && !this.opts.isForeground()) return empty('background');
    if (!platform.isOnline() || !platform.isWifiOrDesktop()) return empty('network');
    if ((this.opts.isMemberLogLoaded && !this.opts.isMemberLogLoaded()) || !memberState) return empty('not-loaded');
    if (!memberState.owners.has(identity.deviceId)) return empty('not-owner');
    if (!ownerView) return empty('no-owner-view');
    if (!keyRing) return empty('no-key-ring');

    const deletedKeys: string[] = [], failedKeys: Array<{ key: string; status?: number }> = [];
    try {
      const latest = await readLatestOwnerGcLog({ vaultId, objectStore, localStore, memberState, keyRing });
      if (latest) this.opts.onGcLog?.(latest);
      if (this.stopped) return empty('stopped');
      const now = clock.now(), quotaBytes = (this.opts.storageQuotaGb ?? DEFAULT_STORAGE_QUOTA_GB) * 1e9, intervalDays = this.opts.gcIntervalDays ?? DEFAULT_GC_INTERVAL_DAYS;
      if (latest) {
        const high = quotaBytes > 0 && latest.payload.usage.bytes >= STORAGE_WARNING_RATIO * quotaBytes;
        if (now - latest.at < Math.max(0, high ? Math.min(intervalDays, 1) : intervalDays) * DAY_MS) return empty('cadence', { latestGcLog: latest });
      }
      const maxPages = Math.max(1, Math.floor(this.opts.maxListPages ?? MAX_GC_LIST_PAGES));
      const { byKey, truncated: usageTruncated, stopped } = await listEntriesCapped(objectStore, `${vaultId}/`, maxPages, Math.max(1, Math.floor(this.opts.listPageSize ?? PAGE_SIZE)), undefined, () => this.stopped);
      if (stopped) return empty('stopped');
      if (usageTruncated) this.opts.onWarning?.({ id: 'storage-quota:truncated', kind: 'storage-quota', message: `Bucket listing reached ${maxPages}-page cap; storage usage may be incomplete.`, detectedAt: now });

      const listing = Array.from(byKey.values()), referencedSnapshots = new Set<string>(), newestByOwner = new Map<string, string>();
      for (const [ownerId, list] of groupOwnerManifests(listing, memberState.owners).entries()) {
        if (list.length > 0) newestByOwner.set(ownerId, list[0].key);
        const st = await this.readManifestRefs(list.slice(0, OWNER_MANIFEST_KEEP_COUNT).map((x) => x.key), ownerId, keyRing, referencedSnapshots);
        if (st !== 'ok') return empty(st === 'stopped' ? 'stopped' : 'manifest-unreadable');
      }
      const plan = (this.opts.planFn ?? planCleanup)(listing, ownerView, referencedSnapshots, memberState, this.opts.getAdoptedCutoffs?.() ?? {}, now, {
        gcGraceDays: this.opts.gcGraceDays ?? DEFAULT_GC_GRACE_DAYS, maxDeletes: this.opts.maxDeletes ?? DEFAULT_MAX_DELETES,
      });
      let finalCandidates = plan.candidates;
      if (finalCandidates.some((c) => toRel(c.key).startsWith('snapshots/docs/'))) {
        const freshRefs = new Set<string>();
        for (const ownerId of memberState.owners) {
          if (this.stopped) return empty('stopped');
          const newKeys = await listAllKeys(objectStore, `${vaultId}/snapshots/manifest/${ownerId}/`, newestByOwner.get(ownerId));
          const st = await this.readManifestRefs(newKeys.slice(-OWNER_MANIFEST_KEEP_COUNT), ownerId, keyRing, freshRefs);
          if (st !== 'ok') return empty(st === 'stopped' ? 'stopped' : 'manifest-unreadable');
        }
        if (freshRefs.size > 0) finalCandidates = finalCandidates.filter((c) => !freshRefs.has(c.key));
      }
      assertDeletableKeys(finalCandidates.map((c) => c.key));
      const finalPlan: CleanupPlan = { candidates: finalCandidates, ...summarize(finalCandidates, (k) => byKey.get(k)?.size ?? 0), usage: plan.usage };
      if (quotaBytes > 0 && finalPlan.usage.bytes >= STORAGE_WARNING_RATIO * quotaBytes) {
        this.opts.onWarning?.({ id: 'storage-quota:usage', kind: 'storage-quota', message: `Bucket usage reached ${Math.round((finalPlan.usage.bytes / quotaBytes) * 100)}% of quota.`, detectedAt: now });
      }
      if (this.stopped) return empty('stopped');

      const epoch = memberState.epoch.n, secret = keyRing.secrets.find((s) => s.epoch === epoch)?.secret;
      if (!secret) return empty('no-key-ring');
      const gcPayload: GcLogPayload = { deletedCountsByPrefix: finalPlan.deletedCountsByPrefix, deletedBytes: finalPlan.deletedBytes, usage: finalPlan.usage, ...(usageTruncated ? { usageTruncated: true } : {}) };
      const logKey = gcLogKey(vaultId, now, identity.deviceId);
      const header: EnvelopeHeader = {
        kind: 'gc-log', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion: this.opts.pluginVersion ?? '0.3.0',
        loroVersion: this.opts.loroVersion ?? '1.21.1', encryption: 'data-key', epoch, vaultId, deviceId: identity.deviceId, publicKey: identity.publicKey, createdAt: now,
      };
      const wire = encodeEnvelope(header, (raw) => sealPayload(dataKey(vaultId, epoch, secret), msgpackEncode(gcPayload, { ignoreUndefined: true }), raw, this.opts.random), (b) => identity.sign(b));
      await putCreateOnly(objectStore, localStore, logKey, wire, { logger, state: this.putState });
      const written: VerifiedGcLogEntry = { key: logKey, ownerDeviceId: identity.deviceId, at: now, payload: gcPayload };
      await localStore.put('meta', META_GC_LOG_CURSOR_KEY, logKey); await localStore.put('meta', META_LAST_GC_LOG_KEY, written);
      this.opts.onGcLog?.(written);

      for (let i = 0; i < finalCandidates.length; i += GC_DELETE_CHUNK_SIZE) {
        if (this.stopped) break;
        const chunk = finalCandidates.slice(i, i + GC_DELETE_CHUNK_SIZE).map((c) => c.key);
        assertDeletableKeys(chunk);
        const res = await objectStore.delete(chunk);
        deletedKeys.push(...res.deleted); failedKeys.push(...res.failed);
        if (res.failed.some((f) => f.status === 403)) { this.stopped = true; this.opts.onSyncHalted?.('auth-denied'); break; }
      }
      if (deletedKeys.length > 0) await quarantine.drop(deletedKeys);
      return { ran: true, gcLogKey: logKey, deletedKeys, failedKeys, plan: finalPlan, usageTruncated, latestGcLog: written };
    } catch (err) {
      if (deletedKeys.length > 0) await quarantine.drop(deletedKeys);
      if (err instanceof ObjectStoreError && err.status === 403) { this.stopped = true; this.opts.onSyncHalted?.('auth-denied'); return empty('auth-denied', { deletedKeys, failedKeys }); }
      throw err;
    }
  }
}
