import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';
import { LoroDoc, VersionVector } from 'loro-crdt';
import { KeyRing, OpenPayloadResult, dataKey, openPayload, sealPayload } from '../members/crypto';
import type { MemberState } from '../members/log';
import { NoteStore } from '../model/note-store';
import { VaultModel } from '../model/vault-model';
import {
  Clock,
  LocalStore,
  Logger,
  ObjectEntry,
  ObjectStore,
  ObjectStoreError,
  PlatformEnv,
  Random,
} from '../ports';
import { DeviceIdentity } from './device-identity';
import type { SyncWarning } from './diagnostics';
import { computeGlobalCovered } from './gc';
export { computeGlobalCovered };
import {
  DecodedEnvelope,
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  decodeEnvelope,
  encodeEnvelope,
  manifestKey,
  parseSeq,
  snapshotKey,
  updateKey,
  verifyEnvelope,
} from './envelope';
import { Outbox } from './outbox';
import {
  DOC_BATCHES_META_KEY,
  DocBatchesIndex,
  POLLER_DEVICES_META_KEY,
  pollerCursorMetaKey,
  pollerIndexedFromMetaKey,
} from './poller';
import {
  compareLex,
  extractSegmentAfterPrefix,
  listAllKeys,
  listAllPrefixes,
  putCreateOnly,
  sha256Hex,
} from './store-utils';
import { META_LAST_SEQ_KEY } from './uploader';
import { BatchVerifier, READ_ONLY_UPDATE_NOTICE } from './verifier';

export const COMPACTION_BATCH_THRESHOLD = 200;
export const COMPACTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const META_LAST_COMPACTION_AT_KEY = 'compactor:lastAt';
export const META_LAST_MANIFEST_NUM_KEY = 'compactor:lastManifestN';
export const META_BATCHES_SINCE_MANIFEST_KEY = 'compactor:batchesSinceManifest';

const MAX_MANIFEST_RETRY_ATTEMPTS = 8;
const CONTIGUOUS_ACCEPTED_SEQ_META_KEY = 'contiguousAcceptedSeq';
const textEncoder = new TextEncoder();

export const textSha256Hex = (text: string): string => sha256Hex(textEncoder.encode(text));
export function emitIgnoredManifestWarning(devId: string, ms: MemberState | null, onWarning: ((w: SyncWarning) => void) | undefined, now: number): void {
  if (!onWarning) return;
  onWarning({ id: `ignored-manifest:${devId}`, kind: 'ignored-manifest', message: `Ignored snapshot files from \`${ms?.knownDevices.get(devId)?.deviceName || devId}\` (not an owner)`, detectedAt: now });
}

export interface R2SyncOptions {
  random?: Random; getKeyRing?: () => KeyRing | null; getCurrentEpoch?: () => number;
  getMemberState?: () => MemberState | null; getAdoptedCutoffs?: () => Record<string, number>;
  refreshKeyRing?: () => Promise<KeyRing | null>;
  onWarning?: (warning: SyncWarning) => void;
  onOwnerViewUpdated?: (ownerView: MergedManifestMap, lastOwnerSnapshotAt: number | null) => void;
}

export function createKeyRingReadSession(getKeyRing: () => KeyRing | null, refreshKeyRing?: () => Promise<KeyRing | null>) {
  let cached: KeyRing | null | undefined, refreshed = false;
  const current = (): KeyRing | null => (cached !== undefined ? cached : getKeyRing());
  const refreshOnce = async (): Promise<KeyRing | null> => {
    if (refreshed || !refreshKeyRing) return null;
    refreshed = true;
    const next = await refreshKeyRing();
    if (next !== null) cached = next;
    return next;
  };
  return {
    getKeyRing: current, refreshOnce,
    async openOrReport(decoded: DecodedEnvelope, key: string, label: string, verifier: BatchVerifier, logger: Logger): Promise<Uint8Array | null> {
      const epoch = decoded.header.epoch;
      if (epoch === undefined) { verifier.reportInvalidBatch(key, `${label} decryption failed`); return null; }
      const ring = current();
      let res: OpenPayloadResult = ring ? openPayload(ring, epoch, decoded.payload, decoded.headerBytes) : { ok: false, reason: 'no-key' };
      if ('reason' in res && res.reason === 'no-key') { const next = await refreshOnce(); if (next) res = openPayload(next, epoch, decoded.payload, decoded.headerBytes); }
      if (!('reason' in res)) return res.plaintext;
      if (res.reason === 'bad-auth') verifier.reportInvalidBatch(key, `${label} decryption failed`);
      else logger.warn(`Skipping ${label}: missing epoch key`, { key, epoch });
      return null;
    },
  };
}
export type KeyRingReadSession = ReturnType<typeof createKeyRingReadSession>;

const tryParseSeq = (key: string): number | undefined => { try { return parseSeq(key); } catch { return undefined; } };

export async function verifyAndOpenBatch(opts: {
  decoded: DecodedEnvelope; key: string; vaultId: string; deviceId: string; verifier: BatchVerifier; logger: Logger;
  memberState: MemberState | null; adoptedCutoffs: Record<string, number>; ringSession: KeyRingReadSession | null;
}): Promise<'unsupported' | { status: 'ok'; plaintext: Uint8Array } | { status: 'rejected'; reason: string }> {
  const { decoded, key, vaultId, deviceId, verifier, logger, memberState, adoptedCutoffs, ringSession } = opts;
  if (memberState !== null) {
    const keySeq = tryParseSeq(key), exp = { expectedVaultId: vaultId, expectedDeviceId: deviceId, ...(keySeq !== undefined ? { expectedSeq: keySeq } : {}) };
    let res = verifier.verify(decoded, exp, memberState, adoptedCutoffs, ringSession ? ringSession.getKeyRing() : null);
    if (res !== 'unsupported' && res.status === 'quarantine' && res.reason === 'no-key' && ringSession) {
      const next = await ringSession.refreshOnce();
      if (next) res = verifier.verify(decoded, exp, memberState, adoptedCutoffs, next);
    }
    return res === 'unsupported' ? 'unsupported' : res.status === 'ok' ? { status: 'ok', plaintext: res.plaintext } : { status: 'rejected', reason: res.reason };
  }
  const res = verifier.verify(decoded, key, { expectedVaultId: vaultId, expectedDeviceId: deviceId });
  if (res === 'unsupported') return 'unsupported';
  if (res !== 'ok') return { status: 'rejected', reason: res.invalid };
  if (!ringSession) return { status: 'ok', plaintext: decoded.payload };
  const plaintext = await ringSession.openOrReport(decoded, key, 'batch', verifier, logger);
  if (!plaintext) return { status: 'rejected', reason: 'no-key' };
  if ((decoded.header.parts ?? []).some((p) => p.offset < 0 || p.length < 0 || p.offset + p.length > plaintext.length)) {
    verifier.reportInvalidBatch(key, 'batch part bounds out of range'); return { status: 'rejected', reason: 'bad-signature' };
  }
  return { status: 'ok', plaintext };
}

function prepareEnvelopeEncryption(vaultId: string, plaintext: Uint8Array, keyRing?: KeyRing, requestedEpoch?: number, random?: Random) {
  if (!keyRing) return { epoch: requestedEpoch ?? 1, payload: plaintext };
  if (keyRing.vaultId !== vaultId) throw new Error('KeyRing vaultId does not match vaultId');
  const epoch = requestedEpoch ?? keyRing.secrets.reduce((m, s) => (s.epoch > m ? s.epoch : m), 0);
  const secret = keyRing.secrets.find((s) => s.epoch === epoch)?.secret;
  if (!secret) throw new Error(`Missing keyRing secret for epoch ${epoch}`);
  const key = dataKey(vaultId, epoch, secret);
  return { epoch, payload: (raw: Uint8Array) => sealPayload(key, plaintext, raw, random) };
}

export type VersionVectorRecord = Record<string, number>;

export interface ManifestDocEntry {
  snapshot: string;
  vv: VersionVectorRecord;
  covered: Record<string, number>;
  textHash?: string;
}

export interface ManifestPayload {
  docs: Record<string, ManifestDocEntry>;
}

export interface MergedDocManifest {
  entries: ManifestDocEntry[];
  /**
   * For a single dominating entry: its `covered` map.
   * For concurrent entries: per-device minimum across all entries (missing = 0).
   */
  covered: Record<string, number>;
}

export type MergedManifestMap = Map<string, MergedDocManifest>;
export type LoadedMergedManifest = MergedManifestMap & { lastOwnerSnapshotAt: number | null };

export interface PolledBatchHeaderSummary {
  deviceId: string;
  seq: number;
  touchedDocIds: readonly string[];
}

export interface CatchUpResult {
  mergedManifest: MergedManifestMap;
  vaultSnapshotCount: number;
  tailBatchesImported: number;
  lastOwnerSnapshotAt: number | null;
}

export interface CompactionResult {
  compacted: boolean;
  reason?: string;
  manifestNum?: number;
  compactedDocIds: string[];
}

export interface CompactOptions {
  force?: boolean;
  polledBatchHeaders?: readonly PolledBatchHeaderSummary[];
}

export interface CompactorOptions extends R2SyncOptions {
  vaultId: string;
  identity: DeviceIdentity;
  vault: VaultModel;
  noteStore: NoteStore;
  outbox: Outbox;
  objectStore: ObjectStore;
  localStore: LocalStore;
  platform: PlatformEnv;
  clock: Clock;
  logger: Logger;
  verifier: BatchVerifier;
  getFetchedDocs: () => ReadonlySet<string>;
  pluginVersion?: string;
  loroVersion?: string;
  batchThreshold?: number;
  compactionIntervalMs?: number;
}

/**
 * Converts a Loro `VersionVector` into a plain msgpack-serializable record.
 */
export function versionVectorToRecord(vv: VersionVector): VersionVectorRecord {
  const raw = vv.toJSON() as unknown;
  const out: VersionVectorRecord = {};
  if (raw instanceof Map) {
    for (const [peer, counter] of raw.entries()) {
      if (typeof counter === 'number' && Number.isFinite(counter) && counter > 0) {
        out[String(peer)] = counter;
      }
    }
  } else if (raw !== null && typeof raw === 'object') {
    for (const [peer, counter] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof counter === 'number' && Number.isFinite(counter) && counter > 0) {
        out[peer] = counter;
      }
    }
  }
  return out;
}

/**
 * Returns true iff version vector `a` dominates (is >=) version vector `b` on
 * every peer.
 */
export function vvDominates(a: VersionVectorRecord, b: VersionVectorRecord): boolean {
  for (const [peer, counter] of Object.entries(b)) {
    if (counter <= 0) continue;
    if ((a[peer] ?? 0) < counter) {
      return false;
    }
  }
  return true;
}

export function vvEqual(a: VersionVectorRecord, b: VersionVectorRecord): boolean {
  return vvDominates(a, b) && vvDominates(b, a);
}

function cloneCovered(covered: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [dev, seq] of Object.entries(covered)) {
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
      out[dev] = seq;
    }
  }
  return out;
}

function maxCovered(
  a: Record<string, number>,
  b: Record<string, number>,
): Record<string, number> {
  const out = cloneCovered(a);
  for (const [dev, seq] of Object.entries(b)) {
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > (out[dev] ?? 0)) {
      out[dev] = seq;
    }
  }
  return out;
}

function minCoveredAcross(entries: readonly ManifestDocEntry[]): Record<string, number> {
  const allDevices = new Set<string>();
  for (const entry of entries) {
    for (const dev of Object.keys(entry.covered)) {
      allDevices.add(dev);
    }
  }
  const out: Record<string, number> = {};
  for (const dev of allDevices) {
    let minVal = Infinity;
    for (const entry of entries) {
      const v = entry.covered[dev] ?? 0;
      if (v < minVal) {
        minVal = v;
      }
    }
    if (Number.isFinite(minVal) && minVal > 0) {
      out[dev] = minVal;
    }
  }
  return out;
}

/**
 * Merges the newest manifest from each device into a per-doc view (§8):
 * - If one entry's `vv` dominates another's, keep only the dominating entry.
 * - If entries are concurrent, keep all concurrent entries and compute the
 *   effective `covered` vector as the per-device minimum across them (treating
 *   missing devices as 0).
 */
export function mergeManifests(manifests: readonly ManifestPayload[]): MergedManifestMap {
  const byDoc = new Map<string, ManifestDocEntry[]>();

  for (const manifest of manifests) {
    if (!manifest || !manifest.docs) continue;
    for (const [docId, entry] of Object.entries(manifest.docs)) {
      if (!entry || typeof entry.snapshot !== 'string') continue;
      const normalized: ManifestDocEntry = {
        snapshot: entry.snapshot,
        vv: { ...entry.vv },
        covered: cloneCovered(entry.covered ?? {}),
        ...(typeof entry.textHash === 'string' && entry.textHash.length > 0 ? { textHash: entry.textHash } : {}),
      };
      const list = byDoc.get(docId);
      if (list) {
        list.push(normalized);
      } else {
        byDoc.set(docId, [normalized]);
      }
    }
  }

  const merged: MergedManifestMap = new Map();

  for (const [docId, candidates] of byDoc.entries()) {
    // Deduplicate equal-vv entries by merging covered with max and picking
    // deterministic snapshot hash
    const deduped: ManifestDocEntry[] = [];
    for (const cand of candidates) {
      const existing = deduped.find((e) => vvEqual(e.vv, cand.vv));
      if (existing) {
        existing.covered = maxCovered(existing.covered, cand.covered);
        if (compareLex(cand.snapshot, existing.snapshot) < 0) {
          existing.snapshot = cand.snapshot;
          if (cand.textHash !== undefined) existing.textHash = cand.textHash;
        } else if (existing.textHash === undefined && cand.textHash !== undefined) {
          existing.textHash = cand.textHash;
        }
      } else {
        deduped.push(cand);
      }
    }

    // Keep only maximal (non-dominated) entries
    const maximal = deduped.filter(
      (entry, idx) =>
        !deduped.some(
          (other, otherIdx) =>
            otherIdx !== idx && vvDominates(other.vv, entry.vv) && !vvDominates(entry.vv, other.vv),
        ),
    );

    maximal.sort((a, b) => compareLex(a.snapshot, b.snapshot));

    const covered =
      maximal.length === 1
        ? cloneCovered(maximal[0].covered)
        : minCoveredAcross(maximal);

    merged.set(docId, {
      entries: maximal,
      covered,
    });
  }

  return merged;
}

/**
 * Builds a cumulative manifest (§8 / Item 40):
 * - Carries forward all known doc entries from `prevMerged`.
 * - Advances `covered[deviceId]` on unchanged/unfetched docs whenever
 *   contiguous `polledBatchHeaders` confirm no batch up to `seq` touched that doc.
 * - Replaces/adds entries for all docs compacted in `updatedDocs`.
 * - Always includes `VAULT_DOC_ID = 'vault'`.
 */
export function buildCumulativeManifest(
  prevMerged: MergedManifestMap,
  updatedDocs: ReadonlyMap<string, ManifestDocEntry> | Record<string, ManifestDocEntry>,
  polledBatchHeaders: readonly PolledBatchHeaderSummary[] = [],
  advanceOpts?: { coveredUpTo: Record<string, number>; docBatches: DocBatchesIndex; indexedFrom?: Readonly<Record<string, number>>; skipDocIds?: ReadonlySet<string> },
): ManifestPayload {
  const docs: Record<string, ManifestDocEntry> = {};

  // Group polled batch headers by deviceId, sorted by seq ascending
  const headersByDevice = new Map<string, PolledBatchHeaderSummary[]>();
  for (const header of polledBatchHeaders) {
    const list = headersByDevice.get(header.deviceId);
    if (list) {
      list.push(header);
    } else {
      headersByDevice.set(header.deviceId, [header]);
    }
  }
  for (const list of headersByDevice.values()) {
    list.sort((a, b) => a.seq - b.seq);
  }

  // Carry forward all known docs from previous merged manifest
  for (const [docId, mergedEntry] of prevMerged.entries()) {
    if (mergedEntry.entries.length === 0) continue;
    const base = mergedEntry.entries[0];
    const covered = cloneCovered(mergedEntry.covered);

    // Advance covered[deviceId] for unchanged/unfetched docs when contiguous
    // polled batch headers confirm no batch touched this doc
    for (const [deviceId, headers] of headersByDevice.entries()) {
      let cur = covered[deviceId] ?? 0;
      for (const h of headers) {
        if (h.seq <= cur) {
          continue;
        }
        if (h.seq !== cur + 1) {
          // Gap in polled sequence numbers: cannot safely advance past gap
          break;
        }
        if (h.touchedDocIds.includes(docId)) {
          // This batch modified docId: cannot advance covered without compacting
          break;
        }
        cur = h.seq;
      }
      if (cur > 0) {
        covered[deviceId] = cur;
      }
    }

    if (advanceOpts && !advanceOpts.skipDocIds?.has(docId)) {
      const refs = advanceOpts.docBatches[docId] ?? [];
      for (const [devId, targetSeq] of Object.entries(advanceOpts.coveredUpTo)) {
        const cur = covered[devId] ?? 0;
        if (typeof targetSeq !== 'number' || !Number.isInteger(targetSeq) || targetSeq <= cur || cur < (advanceOpts.indexedFrom?.[devId] ?? 0)) continue;
        let nextSeq = targetSeq;
        for (const ref of refs) if (ref.deviceId === devId && ref.seq > cur && ref.seq <= nextSeq) nextSeq = ref.seq - 1;
        if (nextSeq > cur) covered[devId] = nextSeq;
      }
    }

    docs[docId] = {
      snapshot: base.snapshot,
      vv: { ...base.vv },
      covered,
      ...(base.textHash !== undefined ? { textHash: base.textHash } : {}),
    };
  }

  // Apply newly compacted doc entries
  const updatedEntries =
    updatedDocs instanceof Map
      ? Array.from(updatedDocs.entries())
      : Object.entries(updatedDocs);

  for (const [docId, entry] of updatedEntries) {
    docs[docId] = {
      snapshot: entry.snapshot,
      vv: { ...entry.vv },
      covered: cloneCovered(entry.covered),
      ...(entry.textHash !== undefined ? { textHash: entry.textHash } : {}),
    };
  }

  if (!docs[VAULT_DOC_ID]) {
    throw new Error(`Cumulative manifest must include ${VAULT_DOC_ID}`);
  }

  return { docs };
}

export function encodeManifestEnvelope(opts: {
  vaultId: string;
  identity: DeviceIdentity;
  manifestNum: number;
  manifest: ManifestPayload;
  createdAt: number;
  pluginVersion?: string;
  loroVersion?: string;
  keyRing?: KeyRing;
  epoch?: number;
  random?: Random;
}): Uint8Array {
  const { epoch, payload } = prepareEnvelopeEncryption(opts.vaultId, msgpackEncode(opts.manifest, { ignoreUndefined: true }), opts.keyRing, opts.epoch, opts.random);
  return encodeEnvelope(
    {
      kind: 'manifest',
      formatVersion: FORMAT_VERSION,
      minReaderVersion: MIN_READER_VERSION,
      pluginVersion: opts.pluginVersion ?? '0.3.0',
      loroVersion: opts.loroVersion ?? '1.21.1',
      encryption: 'data-key',
      epoch,
      vaultId: opts.vaultId,
      deviceId: opts.identity.deviceId,
      publicKey: opts.identity.publicKey,
      seq: opts.manifestNum,
      createdAt: opts.createdAt,
    },
    payload,
    (bytes) => opts.identity.sign(bytes),
  );
}

export function decodeManifestPayload(envelopeOrBytes: DecodedEnvelope | Uint8Array): ManifestPayload {
  const raw = msgpackDecode(
    envelopeOrBytes instanceof Uint8Array ? envelopeOrBytes : envelopeOrBytes.payload,
  ) as unknown;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Manifest payload must decode to an object');
  }
  const obj = raw as Partial<ManifestPayload>;
  if (!obj.docs || typeof obj.docs !== 'object') {
    throw new Error('Manifest payload missing docs map');
  }
  return obj as ManifestPayload;
}

export function encodeSnapshotEnvelope(opts: {
  vaultId: string;
  identity: DeviceIdentity;
  snapshotBytes: Uint8Array;
  createdAt: number;
  pluginVersion?: string;
  loroVersion?: string;
  keyRing?: KeyRing;
  epoch?: number;
  random?: Random;
}): Uint8Array {
  const { epoch, payload } = prepareEnvelopeEncryption(opts.vaultId, opts.snapshotBytes, opts.keyRing, opts.epoch, opts.random);
  return encodeEnvelope(
    {
      kind: 'snapshot',
      formatVersion: FORMAT_VERSION,
      minReaderVersion: MIN_READER_VERSION,
      pluginVersion: opts.pluginVersion ?? '0.3.0',
      loroVersion: opts.loroVersion ?? '1.21.1',
      encryption: 'data-key',
      epoch,
      vaultId: opts.vaultId,
      deviceId: opts.identity.deviceId,
      publicKey: opts.identity.publicKey,
      createdAt: opts.createdAt,
    },
    payload,
    (bytes) => opts.identity.sign(bytes),
  );
}

async function listAllEntries(objectStore: ObjectStore, prefix: string): Promise<ObjectEntry[]> {
  const byKey = new Map<string, ObjectEntry>();
  for (let startAfter: string | undefined; ;) {
    const page = await objectStore.list(prefix, { startAfter });
    let maxKey: string | undefined;
    for (const e of page.entries) { const p = byKey.get(e.key); if (!p || e.lastModified > p.lastModified) byKey.set(e.key, e); if (!maxKey || e.key > maxKey) maxKey = e.key; }
    if (!page.truncated || !maxKey || maxKey === startAfter) break;
    startAfter = maxKey;
  }
  return Array.from(byKey.values()).sort((a, b) => compareLex(a.key, b.key));
}

export async function loadVerifiedSnapshot(opts: {
  vaultId: string; docId: string; expectedHash: string; objectStore: ObjectStore; verifier: BatchVerifier;
  logger: Logger; ringSession: KeyRingReadSession | null; allowedSigners?: ReadonlySet<string>;
}): Promise<'unsupported' | Uint8Array | null> {
  const key = snapshotKey(opts.vaultId, opts.docId, opts.expectedHash), wire = await opts.objectStore.get(key);
  if (wire === null) { opts.logger.warn('Snapshot referenced by manifest not found', { docId: opts.docId, key }); return null; }
  if (opts.allowedSigners !== undefined && sha256Hex(wire) !== opts.expectedHash) { opts.verifier.reportInvalidBatch(key, 'snapshot wire hash mismatch'); return null; }
  let decoded: DecodedEnvelope;
  try { decoded = decodeEnvelope(wire); } catch (err) { opts.verifier.reportInvalidBatch(key, `snapshot decode failed: ${err instanceof Error ? err.message : String(err)}`); return null; }
  const vRes = verifyEnvelope(decoded, { expectedKind: 'snapshot', expectedVaultId: opts.vaultId });
  if (vRes === 'unsupported') { opts.verifier.enterReadOnly(READ_ONLY_UPDATE_NOTICE); return 'unsupported'; }
  if (vRes !== 'ok') { opts.verifier.reportInvalidBatch(key, vRes.invalid); return null; }
  if (opts.allowedSigners !== undefined && !opts.allowedSigners.has(decoded.header.deviceId)) { opts.verifier.reportInvalidBatch(key, 'snapshot signer is not an owner'); return null; }
  return opts.ringSession ? opts.ringSession.openOrReport(decoded, key, 'snapshot', opts.verifier, opts.logger) : decoded.payload;
}

/**
 * Lists `snapshots/manifest/<deviceId>/` for every device, takes the newest
 * verified manifest per device, and merges them.
 */
export async function loadMergedManifest(opts: {
  vaultId: string;
  objectStore: ObjectStore;
  verifier: BatchVerifier;
  logger: Logger;
  getKeyRing?: () => KeyRing | null;
  refreshKeyRing?: () => Promise<KeyRing | null>;
  allowedSigners?: ReadonlySet<string>;
  onIgnoredManifest?: (deviceId: string) => void;
}): Promise<LoadedMergedManifest> {
  const ringSession = opts.getKeyRing ? createKeyRingReadSession(opts.getKeyRing, opts.refreshKeyRing) : null;
  const manifestBase = `${opts.vaultId}/snapshots/manifest/`;
  const devicePrefixes = await listAllPrefixes(opts.objectStore, manifestBase);
  const newestPerDevice: ManifestPayload[] = [];
  const reportedIgnored = new Set<string>();
  let lastOwnerSnapshotAt: number | null = null;

  for (const devPrefix of devicePrefixes) {
    if (opts.verifier.isReadOnly()) {
      break;
    }
    const devId = extractSegmentAfterPrefix(manifestBase, devPrefix);
    if (!devId) continue;
    if (opts.allowedSigners !== undefined && !opts.allowedSigners.has(devId)) {
      if (!reportedIgnored.has(devId)) { reportedIgnored.add(devId); opts.onIgnoredManifest?.(devId); }
      continue;
    }

    const entries = await listAllEntries(opts.objectStore, devPrefix);
    // Iterate newest-first to find the latest valid manifest for this device
    for (let i = entries.length - 1; i >= 0; i--) {
      const { key, lastModified } = entries[i];
      const wire = await opts.objectStore.get(key);
      if (wire === null) continue;

      let decoded: DecodedEnvelope;
      try {
        decoded = decodeEnvelope(wire);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.verifier.reportInvalidBatch(key, `manifest decode failed: ${msg}`);
        continue;
      }

      const verifyRes = verifyEnvelope(decoded);
      if (verifyRes === 'unsupported') {
        opts.verifier.enterReadOnly(READ_ONLY_UPDATE_NOTICE);
        return Object.assign(new Map<string, MergedDocManifest>(), { lastOwnerSnapshotAt: null });
      }
      if (verifyRes !== 'ok') {
        opts.verifier.reportInvalidBatch(key, verifyRes.invalid);
        continue;
      }
      if (
        decoded.header.kind !== 'manifest' ||
        decoded.header.vaultId !== opts.vaultId ||
        decoded.header.deviceId !== devId ||
        (opts.allowedSigners !== undefined && !opts.allowedSigners.has(decoded.header.deviceId))
      ) {
        opts.verifier.reportInvalidBatch(key, 'manifest header mismatch');
        continue;
      }

      const payloadBytes = ringSession
        ? await ringSession.openOrReport(decoded, key, 'manifest', opts.verifier, opts.logger)
        : decoded.payload;
      if (payloadBytes === null) continue;

      try {
        const payload = decodeManifestPayload(payloadBytes);
        newestPerDevice.push(payload);
        if (lastOwnerSnapshotAt === null || lastModified > lastOwnerSnapshotAt) lastOwnerSnapshotAt = lastModified;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.logger.warn('Skipping malformed manifest payload', { key, error: msg });
      }
    }
  }

  return Object.assign(mergeManifests(newestPerDevice), { lastOwnerSnapshotAt });
}

/**
 * Fresh-device / cleared-IDB catch-up helper (§8 / Item 40):
 * 1. Lists `snapshots/manifest/<deviceId>/` and merges newest manifest per device.
 * 2. Downloads and imports vault doc snapshot(s) from the merged manifest.
 * 3. Downloads and imports vault doc tail batches after `covered[deviceId]`,
 *    recording `docBatches` and advancing poller cursors for other devices.
 */
export async function catchUpVault(opts: {
  vaultId: string;
  myDeviceId: string;
  vault: VaultModel;
  objectStore: ObjectStore;
  localStore: LocalStore;
  verifier: BatchVerifier;
  logger: Logger;
  clock?: Clock;
} & Pick<R2SyncOptions, 'getKeyRing' | 'refreshKeyRing' | 'getMemberState' | 'getAdoptedCutoffs' | 'onWarning' | 'onOwnerViewUpdated'>): Promise<CatchUpResult> {
  const memberState = opts.getMemberState?.() ?? null, adoptedCutoffs = opts.getAdoptedCutoffs?.() ?? {};
  const allowedSigners = memberState ? memberState.owners : undefined;
  const ringSession = opts.getKeyRing ? createKeyRingReadSession(opts.getKeyRing, opts.refreshKeyRing) : null;
  const mergedManifest = await loadMergedManifest({
    vaultId: opts.vaultId,
    objectStore: opts.objectStore,
    verifier: opts.verifier,
    logger: opts.logger,
    ...(ringSession ? { getKeyRing: ringSession.getKeyRing, refreshKeyRing: ringSession.refreshOnce } : {}),
    ...(allowedSigners ? { allowedSigners, onIgnoredManifest: (d) => emitIgnoredManifestWarning(d, memberState, opts.onWarning, opts.clock?.now() ?? Date.now()) } : {}),
  });
  opts.onOwnerViewUpdated?.(mergedManifest, mergedManifest.lastOwnerSnapshotAt);

  if (opts.verifier.isReadOnly()) {
    return { mergedManifest, vaultSnapshotCount: 0, tailBatchesImported: 0, lastOwnerSnapshotAt: mergedManifest.lastOwnerSnapshotAt };
  }

  let vaultSnapshotCount = 0;
  let vaultCovered: Record<string, number> = {};

  const vaultManifest = mergedManifest.get(VAULT_DOC_ID);
  if (vaultManifest) {
    for (const entry of vaultManifest.entries) {
      const key = snapshotKey(opts.vaultId, VAULT_DOC_ID, entry.snapshot);
      const wire = await opts.objectStore.get(key);
      if (wire === null) {
        opts.logger.warn('Vault snapshot referenced by manifest not found', { key });
        continue;
      }
      if (allowedSigners && sha256Hex(wire) !== entry.snapshot) { opts.verifier.reportInvalidBatch(key, 'snapshot wire hash mismatch'); continue; }

      let decoded: DecodedEnvelope;
      try {
        decoded = decodeEnvelope(wire);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.verifier.reportInvalidBatch(key, `snapshot decode failed: ${msg}`);
        continue;
      }

      const verifyRes = verifyEnvelope(decoded);
      if (verifyRes === 'unsupported') {
        opts.verifier.enterReadOnly(READ_ONLY_UPDATE_NOTICE);
        return { mergedManifest, vaultSnapshotCount, tailBatchesImported: 0, lastOwnerSnapshotAt: mergedManifest.lastOwnerSnapshotAt };
      }
      if (verifyRes !== 'ok') {
        opts.verifier.reportInvalidBatch(key, verifyRes.invalid);
        continue;
      }
      if (decoded.header.kind !== 'snapshot' || decoded.header.vaultId !== opts.vaultId) {
        opts.verifier.reportInvalidBatch(key, 'snapshot header mismatch');
        continue;
      }
      if (allowedSigners && !allowedSigners.has(decoded.header.deviceId)) { opts.verifier.reportInvalidBatch(key, 'snapshot signer is not an owner'); continue; }

      const snapBytes = ringSession
        ? await ringSession.openOrReport(decoded, key, 'snapshot', opts.verifier, opts.logger)
        : decoded.payload;
      if (snapBytes === null) continue;

      opts.vault.import(snapBytes);
      vaultSnapshotCount += 1;
    }
    if (vaultSnapshotCount > 0 && vaultSnapshotCount === vaultManifest.entries.length) {
      vaultCovered = computeGlobalCovered(mergedManifest);
    }
  }

  // Import vault-doc tail batches across all device prefixes after globalCovered[devId]
  const updatesBase = `${opts.vaultId}/updates/`;
  const deviceIds = memberState ? Array.from(memberState.knownDevices.keys()).sort(compareLex)
    : (await listAllPrefixes(opts.objectStore, updatesBase)).map((p) => extractSegmentAfterPrefix(updatesBase, p)).filter((id): id is string => id !== null);
  const discoveredRemoteDevices = new Set<string>();
  const docBatches =
    (await opts.localStore.get<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY)) ?? {};
  const contiguousAccepted = memberState ? { ...((await opts.localStore.get<Record<string, number>>('meta', CONTIGUOUS_ACCEPTED_SEQ_META_KEY)) ?? {}) } : null;
  let docBatchesDirty = false, contiguousDirty = false, tailBatchesImported = 0;

  for (const devId of deviceIds) {
    if (opts.verifier.isReadOnly()) {
      break;
    }
    if (!memberState && devId !== opts.myDeviceId) {
      discoveredRemoteDevices.add(devId);
    }

    const coveredSeq = vaultCovered[devId] ?? 0;
    const startAfter =
      coveredSeq > 0 ? updateKey(opts.vaultId, devId, coveredSeq) : undefined;
    const keys = await listAllKeys(opts.objectStore, `${updatesBase}${devId}/`, startAfter);

    let lastProcessedKey: string | undefined = startAfter;
    let contiguousSeq = coveredSeq;
    let blocked = false;
    for (const key of keys) {
      if (opts.verifier.isReadOnly()) {
        break;
      }
      const wire = await opts.objectStore.get(key);
      if (wire === null) {
        break;
      }

      let decoded: DecodedEnvelope;
      try {
        decoded = decodeEnvelope(wire);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.verifier.reportInvalidBatch(key, `envelope decode failed: ${msg}`);
        blocked = true;
        if (!memberState) lastProcessedKey = key;
        continue;
      }

      const verifyRes = await verifyAndOpenBatch({
        decoded, key, vaultId: opts.vaultId, deviceId: devId,
        verifier: opts.verifier, logger: opts.logger, memberState, adoptedCutoffs, ringSession,
      });
      if (verifyRes === 'unsupported') break;
      if (verifyRes.status !== 'ok') {
        blocked = true;
        if (!memberState) lastProcessedKey = key;
        continue;
      }

      let seq = 0;
      if (typeof decoded.header.seq === 'number' && Number.isInteger(decoded.header.seq)) {
        seq = decoded.header.seq;
      } else {
        try {
          seq = parseSeq(key);
        } catch {
          seq = 0;
        }
      }

      const parts = decoded.header.parts ?? [];
      const vaultSlices: Uint8Array[] = [];
      const touchedDocs = new Set<string>();

      for (const part of parts) {
        touchedDocs.add(part.docId);
        if (part.docId === VAULT_DOC_ID && part.length > 0) {
          vaultSlices.push(verifyRes.plaintext.subarray(part.offset, part.offset + part.length));
        }
      }

      for (const docId of touchedDocs) {
        const list = docBatches[docId] ? [...docBatches[docId]] : [];
        if (!list.some((r) => r.deviceId === devId && r.seq === seq)) {
          list.push({ deviceId: devId, seq });
          docBatches[docId] = list;
          docBatchesDirty = true;
        }
      }

      if (vaultSlices.length > 0) {
        opts.vault.importBatch(vaultSlices);
        tailBatchesImported += 1;
      }

      if (!blocked && seq === contiguousSeq + 1) contiguousSeq = seq;
      else if (!blocked && seq > contiguousSeq + 1) blocked = true;
      if (!memberState || !blocked) lastProcessedKey = key;
    }

    // Persist cursor for remote devices when vault snapshot caught us up,
    // along with the lowest seq floor we actually indexed into `docBatches`.
    if (devId !== opts.myDeviceId && lastProcessedKey && vaultSnapshotCount > 0) {
      await opts.localStore.put('meta', pollerCursorMetaKey(devId), lastProcessedKey);
      const indexedFromKey = pollerIndexedFromMetaKey(devId);
      const prevIndexedFrom = await opts.localStore.get<number>('meta', indexedFromKey);
      const nextIndexedFrom =
        prevIndexedFrom === undefined ? coveredSeq : Math.min(prevIndexedFrom, coveredSeq);
      await opts.localStore.put('meta', indexedFromKey, nextIndexedFrom);
    }
    if (contiguousAccepted && devId !== opts.myDeviceId && vaultSnapshotCount > 0 && contiguousSeq > (contiguousAccepted[devId] ?? 0)) {
      contiguousAccepted[devId] = contiguousSeq;
      contiguousDirty = true;
    }
  }

  if (docBatchesDirty) {
    await opts.localStore.put('meta', DOC_BATCHES_META_KEY, docBatches);
  }
  if (contiguousAccepted && contiguousDirty) {
    await opts.localStore.put('meta', CONTIGUOUS_ACCEPTED_SEQ_META_KEY, contiguousAccepted);
  }
  if (!memberState && discoveredRemoteDevices.size > 0) {
    await opts.localStore.put(
      'meta',
      POLLER_DEVICES_META_KEY,
      Array.from(discoveredRemoteDevices).sort(compareLex),
    );
  }

  return { mergedManifest, vaultSnapshotCount, tailBatchesImported, lastOwnerSnapshotAt: mergedManifest.lastOwnerSnapshotAt };
}

/**
 * Sequential compactor (Item 40 / §8).
 *
 * - Runs when > 200 batches have accumulated since the newest manifest or once
 *   per day, while foreground and `PlatformEnv.isWifiOrDesktop()`.
 * - Requires empty outbox for compacted docs.
 * - Compacts docs sequentially one at a time (without polluting NoteStore LRU)
 *   to bound mobile WASM RAM.
 * - Uploads `snapshots/docs/<docId>/<sha256>` create-only (skip if `'exists'`),
 *   and writes cumulative manifest `<n>` LAST with `ifNoneMatch` retry.
 * - Skips when read-only or stopped. Never deletes bucket objects.
 */
export class Compactor {
  private readonly vaultId: string;
  private readonly identity: DeviceIdentity;
  private readonly vault: VaultModel;
  private readonly noteStore: NoteStore;
  private readonly outbox: Outbox;
  private readonly objectStore: ObjectStore;
  private readonly localStore: LocalStore;
  private readonly platform: PlatformEnv;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly verifier: BatchVerifier;
  private readonly getFetchedDocs: () => ReadonlySet<string>;
  private readonly pluginVersion: string;
  private readonly loroVersion: string;
  private readonly batchThreshold: number;
  private readonly compactionIntervalMs: number;
  private readonly r2: R2SyncOptions;

  private readonly conditionalPutState: { conditionalPut?: boolean } = {};
  private inFlight: Promise<CompactionResult> | null = null;
  private inFlightForced = false;
  private stopped = false;

  constructor(opts: CompactorOptions) {
    this.vaultId = opts.vaultId;
    this.identity = opts.identity;
    this.vault = opts.vault;
    this.noteStore = opts.noteStore;
    this.outbox = opts.outbox;
    this.objectStore = opts.objectStore;
    this.localStore = opts.localStore;
    this.platform = opts.platform;
    this.clock = opts.clock;
    this.logger = opts.logger;
    this.verifier = opts.verifier;
    this.getFetchedDocs = opts.getFetchedDocs;
    this.pluginVersion = opts.pluginVersion ?? '0.3.0';
    this.loroVersion = opts.loroVersion ?? '1.21.1';
    this.batchThreshold = opts.batchThreshold ?? COMPACTION_BATCH_THRESHOLD;
    this.compactionIntervalMs = opts.compactionIntervalMs ?? COMPACTION_INTERVAL_MS;
    this.r2 = opts;
  }

  async recordBatches(count: number): Promise<void> {
    if (count <= 0) return;
    const prev =
      (await this.localStore.get<number>('meta', META_BATCHES_SINCE_MANIFEST_KEY)) ?? 0;
    await this.localStore.put('meta', META_BATCHES_SINCE_MANIFEST_KEY, prev + count);
  }

  stop(): void { this.stopped = true; }

  async shouldCompact(): Promise<boolean> {
    if (this.stopped || this.verifier.isReadOnly()) return false;
    const ms = this.r2.getMemberState?.() ?? null;
    if (ms && !ms.owners.has(this.identity.deviceId)) return false;
    if (!this.platform.isOnline() || !this.platform.isWifiOrDesktop()) {
      return false;
    }
    const batchesSince =
      (await this.localStore.get<number>('meta', META_BATCHES_SINCE_MANIFEST_KEY)) ?? 0;
    if (batchesSince > this.batchThreshold) {
      return true;
    }
    const lastAt = await this.localStore.get<number>('meta', META_LAST_COMPACTION_AT_KEY);
    if (lastAt === undefined) {
      return batchesSince > 0;
    }
    return this.clock.now() - lastAt >= this.compactionIntervalMs && batchesSince > 0;
  }

  async maybeCompact(): Promise<CompactionResult> {
    return this.compact({ force: false });
  }

  /**
   * Executes one sequential compaction pass. Single-flight.
   * When `opts.force` is true, bypasses the batch-count / interval thresholds
   * and the Wi-Fi/desktop check while still enforcing read-only, online, and
   * outbox-empty preconditions.
   */
  async compact(opts?: CompactOptions): Promise<CompactionResult> {
    if (this.stopped) return { compacted: false, reason: 'stopped', compactedDocIds: [] };
    const force = opts?.force === true;
    if (!force && !(await this.shouldCompact())) {
      return {
        compacted: false,
        reason: 'threshold-not-met',
        compactedDocIds: [],
      };
    }
    if (this.inFlight) {
      if (!force || this.inFlightForced) {
        return this.inFlight;
      }
      // A non-forced background compaction is in flight; wait for it to settle
      // (preserving single-flight) and then execute a fresh forced pass.
      await this.inFlight.catch(() => undefined);
      if (this.stopped) return { compacted: false, reason: 'stopped', compactedDocIds: [] };
      if (this.inFlight) {
        return this.inFlight;
      }
    }
    const run = this.executeCompaction(opts?.polledBatchHeaders ?? [], force);
    this.inFlight = run;
    this.inFlightForced = force;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) {
        this.inFlight = null;
        this.inFlightForced = false;
      }
    }
  }

  /**
   * Forces one sequential compaction pass regardless of batch/time thresholds.
   * Single-flight.
   */
  async compactNow(
    polledBatchHeaders: readonly PolledBatchHeaderSummary[] = [],
  ): Promise<CompactionResult> {
    return this.compact({ force: true, polledBatchHeaders });
  }

  private async putCreateOnly(
    key: string,
    body: Uint8Array,
  ): Promise<'created' | 'exists'> {
    return putCreateOnly(this.objectStore, this.localStore, key, body, {
      state: this.conditionalPutState,
    });
  }

  private async currentCoveredVector(): Promise<Record<string, number>> {
    const covered: Record<string, number> = {};

    const ownSeq = (await this.localStore.get<number>('meta', META_LAST_SEQ_KEY)) ?? 0;
    if (ownSeq > 0) {
      covered[this.identity.deviceId] = ownSeq;
    }

    const memberState = this.r2.getMemberState?.() ?? null;
    if (memberState) {
      const contiguous =
        (await this.localStore.get<Record<string, number>>('meta', CONTIGUOUS_ACCEPTED_SEQ_META_KEY)) ?? {};
      for (const devId of memberState.knownDevices.keys()) {
        const seq = devId === this.identity.deviceId ? 0 : contiguous[devId];
        if (typeof seq === 'number' && Number.isInteger(seq) && seq > 0) covered[devId] = seq;
      }
      return covered;
    }

    const remoteDevices =
      (await this.localStore.get<string[]>('meta', POLLER_DEVICES_META_KEY)) ?? [];
    for (const devId of remoteDevices) {
      const cursor = await this.localStore.get<string>('meta', pollerCursorMetaKey(devId));
      if (!cursor) continue;
      try {
        const seq = parseSeq(cursor);
        if (seq > 0) {
          covered[devId] = seq;
        }
      } catch {
        // ignore invalid cursor
      }
    }

    return covered;
  }

  private async listHighestOwnManifestNum(): Promise<number> {
    const prefix = `${this.vaultId}/snapshots/manifest/${this.identity.deviceId}/`;
    const keys = await listAllKeys(this.objectStore, prefix);
    let highest = 0;
    for (const key of keys) {
      try {
        const n = parseSeq(key);
        if (n > highest) highest = n;
      } catch {
        // ignore non-numeric keys
      }
    }
    return highest;
  }

  private async resolveCompactionKey(ringSession: KeyRingReadSession | null): Promise<{ keyRing?: KeyRing; epoch?: number } | null> {
    if (!ringSession) return { epoch: this.r2.getCurrentEpoch?.() };
    const mEp = this.r2.getMemberState?.()?.epoch.n;
    const pick = (r: KeyRing | null) => this.r2.getCurrentEpoch ? this.r2.getCurrentEpoch()
      : mEp && mEp > 0 ? mEp : r ? r.secrets.reduce((m, s) => (s.epoch > m ? s.epoch : m), 0) : 0;
    let ring = ringSession.getKeyRing(), epoch = pick(ring);
    if (!ring || epoch < 1 || !ring.secrets.some((s) => s.epoch === epoch)) {
      const next = await ringSession.refreshOnce(); if (next) { ring = next; epoch = pick(ring); }
    }
    if (!ring || epoch < 1 || !ring.secrets.some((s) => s.epoch === epoch)) {
      this.logger.warn('Skipping compaction: missing key ring or epoch secret', { epoch }); return null;
    }
    if (ring.vaultId !== this.vaultId) throw new Error('KeyRing vaultId does not match compactor vaultId');
    return { keyRing: ring, epoch };
  }

  private async executeCompaction(
    polledBatchHeaders: readonly PolledBatchHeaderSummary[],
    force: boolean,
  ): Promise<CompactionResult> {
    if (this.stopped) return { compacted: false, reason: 'stopped', compactedDocIds: [] };
    if (this.vaultId.length === 0) {
      return { compacted: false, reason: 'vault-not-configured', compactedDocIds: [] };
    }
    const memberState = this.r2.getMemberState?.() ?? null;
    if (memberState && !memberState.owners.has(this.identity.deviceId)) return { compacted: false, reason: 'not-owner', compactedDocIds: [] };
    if (this.verifier.isReadOnly()) {
      return { compacted: false, reason: 'read-only', compactedDocIds: [] };
    }
    if (!this.platform.isOnline()) {
      return {
        compacted: false,
        reason: force ? 'offline' : 'offline-or-metered',
        compactedDocIds: [],
      };
    }
    if (!force && !this.platform.isWifiOrDesktop()) {
      return { compacted: false, reason: 'offline-or-metered', compactedDocIds: [] };
    }

    // Precondition: vault doc must have no pending outbox entries
    await this.outbox.drain();
    if (await this.outbox.hasPending(VAULT_DOC_ID)) {
      return { compacted: false, reason: 'vault-outbox-pending', compactedDocIds: [] };
    }

    // Flush dirty note docs to LocalStore('notes') so sequential reads are current
    await this.noteStore.flush();

    const allowedSigners = memberState ? memberState.owners : undefined;
    const adoptedCutoffs = this.r2.getAdoptedCutoffs?.() ?? {};
    const ringSession = this.r2.getKeyRing ? createKeyRingReadSession(this.r2.getKeyRing, this.r2.refreshKeyRing) : null;
    const prevMerged = await loadMergedManifest({
      vaultId: this.vaultId,
      objectStore: this.objectStore,
      verifier: this.verifier,
      logger: this.logger,
      ...(ringSession ? { getKeyRing: ringSession.getKeyRing, refreshKeyRing: ringSession.refreshOnce } : {}),
      ...(allowedSigners ? { allowedSigners, onIgnoredManifest: (d) => emitIgnoredManifestWarning(d, memberState, this.r2.onWarning, this.clock.now()) } : {}),
    });
    if (this.stopped) return { compacted: false, reason: 'stopped', compactedDocIds: [] };
    if (this.verifier.isReadOnly()) {
      return { compacted: false, reason: 'read-only', compactedDocIds: [] };
    }
    const writeKey = await this.resolveCompactionKey(ringSession);
    if (writeKey === null) return { compacted: false, reason: 'no-key', compactedDocIds: [] };
    const encOpts = { keyRing: writeKey.keyRing, epoch: writeKey.epoch, random: this.r2.random };

    const covered = await this.currentCoveredVector();
    const docBatches = (await this.localStore.get<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY)) ?? {};
    const indexedFrom: Record<string, number> = {};
    for (const devId of Object.keys(covered)) {
      if (devId === this.identity.deviceId) continue;
      const floor = await this.localStore.get<number>('meta', pollerIndexedFromMetaKey(devId));
      if (typeof floor === 'number' && Number.isInteger(floor) && floor > 0) indexedFrom[devId] = floor;
    }
    const updatedDocs = new Map<string, ManifestDocEntry>();
    const compactedDocIds: string[] = [];
    const pendingOutboxDocs = new Set<string>();

    // 1. Compact vault doc first (textHash omitted)
    const vaultSnapshotBytes = this.vault.export('snapshot');
    const vaultWire = encodeSnapshotEnvelope({
      vaultId: this.vaultId,
      identity: this.identity,
      snapshotBytes: vaultSnapshotBytes,
      createdAt: this.clock.now(),
      pluginVersion: this.pluginVersion,
      loroVersion: this.loroVersion,
      ...encOpts,
    });
    const vaultHash = sha256Hex(vaultWire);
    await this.putCreateOnly(
      snapshotKey(this.vaultId, VAULT_DOC_ID, vaultHash),
      vaultWire,
    );
    updatedDocs.set(VAULT_DOC_ID, {
      snapshot: vaultHash,
      vv: versionVectorToRecord(this.vault.version()),
      covered,
    });
    compactedDocIds.push(VAULT_DOC_ID);

    // 2. Compact each fetched markdown doc sequentially (one at a time to bound WASM RAM)
    const fetchedDocs = this.getFetchedDocs();
    const candidateDocIds = Array.from(fetchedDocs).sort(compareLex);

    for (const docId of candidateDocIds) {
      if (this.stopped) return { compacted: false, reason: 'stopped', compactedDocIds: [] };
      if (docId === VAULT_DOC_ID || this.vault.getRegistryEntry(docId)?.kind === 'binary') continue;
      if (await this.outbox.hasPending(docId)) {
        // Outbox-empty precondition: skip docs with unuploaded local edits
        pendingOutboxDocs.add(docId);
        continue;
      }

      const storedBytes = await this.localStore.get<Uint8Array>('notes', docId);
      if (!storedBytes || storedBytes.length === 0) {
        continue;
      }

      // Load into a short-lived LoroDoc outside NoteStore LRU so RAM stays bounded to 1 doc
      const tempDoc = new LoroDoc();
      tempDoc.import(storedBytes);
      const vvRecord = versionVectorToRecord(tempDoc.version());
      const prevDoc = prevMerged.get(docId);
      if (prevDoc && prevDoc.entries.length === 1 && vvEqual(vvRecord, prevDoc.entries[0].vv) && prevDoc.entries[0].textHash !== undefined) {
        continue;
      }
      const snapBytes = tempDoc.export({ mode: 'snapshot' });
      const textHash = textSha256Hex(tempDoc.getText('text').toString());
      const snapWire = encodeSnapshotEnvelope({
        vaultId: this.vaultId,
        identity: this.identity,
        snapshotBytes: snapBytes,
        createdAt: this.clock.now(),
        pluginVersion: this.pluginVersion,
        loroVersion: this.loroVersion,
        ...encOpts,
      });
      const snapHash = sha256Hex(snapWire);

      await this.putCreateOnly(snapshotKey(this.vaultId, docId, snapHash), snapWire);

      updatedDocs.set(docId, {
        snapshot: snapHash,
        vv: vvRecord,
        covered,
        textHash,
      });
      compactedDocIds.push(docId);
    }

    // 3. Rebuild unfetched changed docs one at a time in a throwaway doc and evict
    const unfetchedIds = new Set<string>(Object.entries(docBatches)
      .filter(([id, refs]) => id !== VAULT_DOC_ID && !fetchedDocs.has(id) && refs.some((r) => r.seq > (prevMerged.get(id)?.covered[r.deviceId] ?? 0)))
      .map(([id]) => id));
    for (const [id, mDoc] of prevMerged.entries()) if (id !== VAULT_DOC_ID && !fetchedDocs.has(id) && mDoc.entries.length > 1) unfetchedIds.add(id);
    for (const docId of Array.from(unfetchedIds).sort(compareLex)) {
      if (this.stopped) return { compacted: false, reason: 'stopped', compactedDocIds: [] };
      if (this.vault.getRegistryEntry(docId)?.kind === 'binary') continue;
      if (await this.outbox.hasPending(docId)) { pendingOutboxDocs.add(docId); continue; }
      const rebuilt = await this.rebuildUnfetchedDoc(docId, prevMerged.get(docId), docBatches[docId] ?? [], memberState, adoptedCutoffs, ringSession, allowedSigners);
      if (rebuilt === 'unsupported') return { compacted: false, reason: 'read-only', compactedDocIds: [] };
      if (!rebuilt) continue;
      const snapWire = encodeSnapshotEnvelope({ vaultId: this.vaultId, identity: this.identity, snapshotBytes: rebuilt.snapBytes, createdAt: this.clock.now(), pluginVersion: this.pluginVersion, loroVersion: this.loroVersion, ...encOpts });
      const snapHash = sha256Hex(snapWire);
      await this.putCreateOnly(snapshotKey(this.vaultId, docId, snapHash), snapWire);
      updatedDocs.set(docId, { snapshot: snapHash, vv: rebuilt.vv, covered, textHash: rebuilt.textHash });
      compactedDocIds.push(docId);
    }

    // 4. Build cumulative manifest and write it LAST with ifNoneMatch retry on <n>
    const manifest = buildCumulativeManifest(prevMerged, updatedDocs, polledBatchHeaders, {
      coveredUpTo: covered, docBatches, indexedFrom, skipDocIds: pendingOutboxDocs,
    });
    const localHigh =
      (await this.localStore.get<number>('meta', META_LAST_MANIFEST_NUM_KEY)) ?? 0;
    const listedHigh = await this.listHighestOwnManifestNum();
    let manifestNum = Math.max(localHigh, listedHigh) + 1;
    let writtenNum: number | undefined;

    for (let attempt = 0; attempt < MAX_MANIFEST_RETRY_ATTEMPTS; attempt++) {
      if (this.stopped) return { compacted: false, reason: 'stopped', compactedDocIds: [] };
      const key = manifestKey(this.vaultId, this.identity.deviceId, manifestNum);
      const wire = encodeManifestEnvelope({
        vaultId: this.vaultId,
        identity: this.identity,
        manifestNum,
        manifest,
        createdAt: this.clock.now(),
        pluginVersion: this.pluginVersion,
        loroVersion: this.loroVersion,
        ...encOpts,
      });

      const res = await this.putCreateOnly(key, wire);
      if (res === 'created') {
        writtenNum = manifestNum;
        break;
      }

      const refreshed = await this.listHighestOwnManifestNum();
      manifestNum = Math.max(manifestNum, refreshed) + 1;
    }

    if (writtenNum === undefined) {
      throw new ObjectStoreError(
        'put',
        412,
        `Exhausted ${MAX_MANIFEST_RETRY_ATTEMPTS} retries writing manifest`,
      );
    }

    const compactedAt = this.clock.now();
    await this.localStore.put('meta', META_LAST_MANIFEST_NUM_KEY, writtenNum);
    await this.localStore.put('meta', META_LAST_COMPACTION_AT_KEY, compactedAt);
    await this.localStore.put('meta', META_BATCHES_SINCE_MANIFEST_KEY, 0);
    this.r2.onOwnerViewUpdated?.(mergeManifests([manifest]), compactedAt);

    this.logger.info('Compaction complete', {
      manifestNum: writtenNum,
      compactedDocs: compactedDocIds.length,
    });

    return {
      compacted: true,
      manifestNum: writtenNum,
      compactedDocIds,
    };
  }

  private async rebuildUnfetchedDoc(
    docId: string, prevDoc: MergedDocManifest | undefined, refs: DocBatchesIndex[string],
    memberState: MemberState | null, adoptedCutoffs: Record<string, number>,
    ringSession: KeyRingReadSession | null, allowedSigners: ReadonlySet<string> | undefined,
  ): Promise<'unsupported' | { snapBytes: Uint8Array; vv: VersionVectorRecord; textHash: string } | null> {
    const prevCov = prevDoc?.covered ?? {}, seen = new Set<string>();
    const pending = refs.filter((r) => r.seq > (prevCov[r.deviceId] ?? 0) && !seen.has(`${r.deviceId}:${r.seq}`) && (seen.add(`${r.deviceId}:${r.seq}`), true))
      .sort((a, b) => compareLex(a.deviceId, b.deviceId) || a.seq - b.seq);
    if (pending.length === 0 && (!prevDoc || prevDoc.entries.length <= 1)) return null;
    const tempDoc = new LoroDoc();
    for (const entry of prevDoc?.entries ?? []) {
      const snapRes = await loadVerifiedSnapshot({ vaultId: this.vaultId, docId, expectedHash: entry.snapshot, objectStore: this.objectStore, verifier: this.verifier, logger: this.logger, ringSession, allowedSigners });
      if (snapRes === 'unsupported') return 'unsupported';
      if (snapRes === null) return null;
      try { tempDoc.import(snapRes); } catch { return null; }
    }
    const slices: Uint8Array[] = [];
    for (const ref of pending) {
      const key = updateKey(this.vaultId, ref.deviceId, ref.seq), wire = await this.objectStore.get(key);
      if (wire === null) return null;
      let decoded: DecodedEnvelope;
      try { decoded = decodeEnvelope(wire); } catch (err) { this.verifier.reportInvalidBatch(key, `envelope decode failed: ${err instanceof Error ? err.message : String(err)}`); return null; }
      const vRes = await verifyAndOpenBatch({ decoded, key, vaultId: this.vaultId, deviceId: ref.deviceId, verifier: this.verifier, logger: this.logger, memberState, adoptedCutoffs, ringSession });
      if (vRes === 'unsupported') return 'unsupported';
      if (vRes.status !== 'ok') return null;
      for (const p of decoded.header.parts ?? []) if (p.docId === docId && p.length > 0) slices.push(vRes.plaintext.subarray(p.offset, p.offset + p.length));
    }
    if (slices.length > 0) { try { tempDoc.importBatch(slices); } catch { return null; } }
    return { snapBytes: tempDoc.export({ mode: 'snapshot' }), vv: versionVectorToRecord(tempDoc.version()), textHash: textSha256Hex(tempDoc.getText('text').toString()) };
  }
}
