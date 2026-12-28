import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';
import { sha256 } from '@noble/hashes/sha256';
import { LoroDoc, VersionVector } from 'loro-crdt';
import { NoteStore } from '../model/note-store';
import { ComputedView, computeView } from '../model/tree-view';
import { VaultModel } from '../model/vault-model';
import {
  Clock,
  LocalStore,
  Logger,
  ObjectStore,
  ObjectStoreError,
  PlatformEnv,
} from '../ports';
import { DeviceIdentity } from './device-identity';
import {
  DecodedEnvelope,
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  decodeEnvelope,
  encodeEnvelope,
  manifestKey,
  mirrorKey,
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
import { META_CONDITIONAL_PUT_KEY, META_LAST_SEQ_KEY } from './uploader';
import { BatchVerifier, READ_ONLY_UPDATE_NOTICE } from './verifier';

export const COMPACTION_BATCH_THRESHOLD = 200;
export const COMPACTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const META_LAST_COMPACTION_AT_KEY = 'compactor:lastAt';
export const META_LAST_MANIFEST_NUM_KEY = 'compactor:lastManifestN';
export const META_BATCHES_SINCE_MANIFEST_KEY = 'compactor:batchesSinceManifest';
export const META_MIRROR_HASHES_KEY = 'mirror:hashes';
export const MIRROR_INDEX_PATH = '_index.json';

const MAX_MANIFEST_RETRY_ATTEMPTS = 8;
const textEncoder = new TextEncoder();

export type VersionVectorRecord = Record<string, number>;

export interface ManifestDocEntry {
  snapshot: string;
  vv: VersionVectorRecord;
  covered: Record<string, number>;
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

export interface PolledBatchHeaderSummary {
  deviceId: string;
  seq: number;
  touchedDocIds: readonly string[];
}

export interface MirrorIndexPayload {
  updatedAt: number;
  paths: string[];
}

export interface MirrorWriteResult {
  writtenPaths: string[];
  livePaths: string[];
}

export interface CatchUpResult {
  mergedManifest: MergedManifestMap;
  vaultSnapshotCount: number;
  tailBatchesImported: number;
}

export interface CompactionResult {
  compacted: boolean;
  reason?: string;
  manifestNum?: number;
  compactedDocIds: string[];
  mirrorWrittenPaths: string[];
}

export interface CompactOptions {
  force?: boolean;
  polledBatchHeaders?: readonly PolledBatchHeaderSummary[];
}

export interface CompactorOptions {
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

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sha256Hex(bytes: Uint8Array): string {
  const digest = sha256(bytes);
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function isUnsupportedConditionalPutError(err: unknown): boolean {
  return (
    err instanceof ObjectStoreError &&
    err.op === 'put' &&
    (err.status === 501 || err.status === 400)
  );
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

    docs[docId] = {
      snapshot: base.snapshot,
      vv: { ...base.vv },
      covered,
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
}): Uint8Array {
  const payload = msgpackEncode(opts.manifest, { ignoreUndefined: true });
  return encodeEnvelope(
    {
      kind: 'manifest',
      formatVersion: FORMAT_VERSION,
      minReaderVersion: MIN_READER_VERSION,
      pluginVersion: opts.pluginVersion ?? '0.2.0',
      loroVersion: opts.loroVersion ?? '1.21.1',
      encrypted: false,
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

export function decodeManifestPayload(envelope: DecodedEnvelope): ManifestPayload {
  const raw = msgpackDecode(envelope.payload) as unknown;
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
}): Uint8Array {
  return encodeEnvelope(
    {
      kind: 'snapshot',
      formatVersion: FORMAT_VERSION,
      minReaderVersion: MIN_READER_VERSION,
      pluginVersion: opts.pluginVersion ?? '0.2.0',
      loroVersion: opts.loroVersion ?? '1.21.1',
      encrypted: false,
      vaultId: opts.vaultId,
      deviceId: opts.identity.deviceId,
      publicKey: opts.identity.publicKey,
      createdAt: opts.createdAt,
    },
    opts.snapshotBytes,
    (bytes) => opts.identity.sign(bytes),
  );
}

async function listAllPrefixes(
  objectStore: ObjectStore,
  prefix: string,
): Promise<string[]> {
  const prefixes = new Set<string>();
  let startAfter: string | undefined;

  for (;;) {
    const page = await objectStore.list(prefix, { delimiter: '/', startAfter });
    let lastItem: string | undefined;
    for (const p of page.prefixes) {
      prefixes.add(p);
      if (!lastItem || p > lastItem) lastItem = p;
    }
    for (const k of page.keys) {
      if (!lastItem || k > lastItem) lastItem = k;
    }
    if (!page.truncated || !lastItem || lastItem === startAfter) {
      break;
    }
    startAfter = lastItem;
  }

  return Array.from(prefixes).sort(compareLex);
}

async function listAllKeys(
  objectStore: ObjectStore,
  prefix: string,
  initialStartAfter?: string,
): Promise<string[]> {
  const keySet = new Set<string>();
  let startAfter = initialStartAfter;

  for (;;) {
    const page = await objectStore.list(prefix, { startAfter });
    let maxKey: string | undefined;
    for (const key of page.keys) {
      if (initialStartAfter !== undefined && key <= initialStartAfter) {
        continue;
      }
      keySet.add(key);
      if (!maxKey || key > maxKey) maxKey = key;
    }
    if (!page.truncated || !maxKey || maxKey === startAfter) {
      break;
    }
    startAfter = maxKey;
  }

  return Array.from(keySet).sort(compareLex);
}

function extractSegmentAfterPrefix(basePrefix: string, fullPrefix: string): string | null {
  if (!fullPrefix.startsWith(basePrefix)) return null;
  const rest = fullPrefix.slice(basePrefix.length).replace(/\/+$/, '');
  if (rest.length === 0 || rest.includes('/')) return null;
  return rest;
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
}): Promise<MergedManifestMap> {
  const manifestBase = `${opts.vaultId}/snapshots/manifest/`;
  const devicePrefixes = await listAllPrefixes(opts.objectStore, manifestBase);
  const newestPerDevice: ManifestPayload[] = [];

  for (const devPrefix of devicePrefixes) {
    if (opts.verifier.isReadOnly()) {
      break;
    }
    const devId = extractSegmentAfterPrefix(manifestBase, devPrefix);
    if (!devId) continue;

    const keys = await listAllKeys(opts.objectStore, devPrefix);
    // Iterate newest-first to find the latest valid manifest for this device
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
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
        return new Map();
      }
      if (verifyRes !== 'ok') {
        opts.verifier.reportInvalidBatch(key, verifyRes.invalid);
        continue;
      }
      if (
        decoded.header.kind !== 'manifest' ||
        decoded.header.vaultId !== opts.vaultId ||
        decoded.header.deviceId !== devId
      ) {
        opts.verifier.reportInvalidBatch(key, 'manifest header mismatch');
        continue;
      }

      try {
        const payload = decodeManifestPayload(decoded);
        newestPerDevice.push(payload);
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.logger.warn('Skipping malformed manifest payload', { key, error: msg });
      }
    }
  }

  return mergeManifests(newestPerDevice);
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
}): Promise<CatchUpResult> {
  const mergedManifest = await loadMergedManifest({
    vaultId: opts.vaultId,
    objectStore: opts.objectStore,
    verifier: opts.verifier,
    logger: opts.logger,
  });

  if (opts.verifier.isReadOnly()) {
    return { mergedManifest, vaultSnapshotCount: 0, tailBatchesImported: 0 };
  }

  let vaultSnapshotCount = 0;
  let vaultCovered: Record<string, number> = {};

  const vaultManifest = mergedManifest.get(VAULT_DOC_ID);
  if (vaultManifest) {
    vaultCovered = vaultManifest.covered;
    for (const entry of vaultManifest.entries) {
      const key = snapshotKey(opts.vaultId, VAULT_DOC_ID, entry.snapshot);
      const wire = await opts.objectStore.get(key);
      if (wire === null) {
        opts.logger.warn('Vault snapshot referenced by manifest not found', { key });
        continue;
      }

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
        return { mergedManifest, vaultSnapshotCount, tailBatchesImported: 0 };
      }
      if (verifyRes !== 'ok') {
        opts.verifier.reportInvalidBatch(key, verifyRes.invalid);
        continue;
      }
      if (decoded.header.kind !== 'snapshot' || decoded.header.vaultId !== opts.vaultId) {
        opts.verifier.reportInvalidBatch(key, 'snapshot header mismatch');
        continue;
      }

      opts.vault.import(decoded.payload);
      vaultSnapshotCount += 1;
    }
  }

  // Import vault-doc tail batches across all device prefixes after covered[devId]
  const updatesBase = `${opts.vaultId}/updates/`;
  const updatePrefixes = await listAllPrefixes(opts.objectStore, updatesBase);
  const discoveredRemoteDevices = new Set<string>();
  const docBatches =
    (await opts.localStore.get<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY)) ?? {};
  let docBatchesDirty = false;
  let tailBatchesImported = 0;

  for (const devPrefix of updatePrefixes) {
    if (opts.verifier.isReadOnly()) {
      break;
    }
    const devId = extractSegmentAfterPrefix(updatesBase, devPrefix);
    if (!devId) continue;
    if (devId !== opts.myDeviceId) {
      discoveredRemoteDevices.add(devId);
    }

    const coveredSeq = vaultCovered[devId] ?? 0;
    const startAfter =
      coveredSeq > 0 ? updateKey(opts.vaultId, devId, coveredSeq) : undefined;
    const keys = await listAllKeys(opts.objectStore, devPrefix, startAfter);

    let lastProcessedKey: string | undefined = startAfter;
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
        lastProcessedKey = key;
        continue;
      }

      const verifyRes = opts.verifier.verify(decoded, key, {
        expectedVaultId: opts.vaultId,
        expectedDeviceId: devId,
      });
      if (verifyRes === 'unsupported') {
        break;
      }
      if (verifyRes !== 'ok') {
        lastProcessedKey = key;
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
          vaultSlices.push(decoded.payload.subarray(part.offset, part.offset + part.length));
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

      lastProcessedKey = key;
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
  }

  if (docBatchesDirty) {
    await opts.localStore.put('meta', DOC_BATCHES_META_KEY, docBatches);
  }
  if (discoveredRemoteDevices.size > 0) {
    await opts.localStore.put(
      'meta',
      POLLER_DEVICES_META_KEY,
      Array.from(discoveredRemoteDevices).sort(compareLex),
    );
  }

  return { mergedManifest, vaultSnapshotCount, tailBatchesImported };
}

/**
 * Plain-markdown `mirror/` writer (§8 / G7 / D11):
 * - Plain `PUT` (overwrites allowed under `mirror/` only) for fetched notes
 *   whose text changed since last mirror write.
 * - Never mirrors placeholders.
 * - Rewrites `mirror/_index.json` with the current sorted list of live paths.
 * - Never deletes bucket objects.
 */
export async function writeMirror(opts: {
  vaultId: string;
  view: ComputedView;
  textByDocId: ReadonlyMap<string, string>;
  objectStore: ObjectStore;
  localStore: LocalStore;
  clock: Clock;
}): Promise<MirrorWriteResult> {
  const prevHashes =
    (await opts.localStore.get<Record<string, string>>('meta', META_MIRROR_HASHES_KEY)) ?? {};
  const nextHashes: Record<string, string> = { ...prevHashes };
  const writtenPaths: string[] = [];
  const livePaths: string[] = [];

  for (const [diskPath, entry] of opts.view.entries.entries()) {
    if (entry.kind !== 'md' || !entry.fetched) {
      // Never mirror placeholders or binary attachments
      continue;
    }
    livePaths.push(diskPath);

    const text = opts.textByDocId.get(entry.docId);
    if (text === undefined) {
      continue;
    }

    const bytes = textEncoder.encode(text);
    const hash = sha256Hex(bytes);
    if (prevHashes[diskPath] === hash) {
      continue;
    }

    // Overwrites are explicitly allowed under mirror/ only
    await opts.objectStore.put(mirrorKey(opts.vaultId, diskPath), bytes);
    nextHashes[diskPath] = hash;
    writtenPaths.push(diskPath);
  }

  livePaths.sort(compareLex);
  const indexPayload: MirrorIndexPayload = {
    updatedAt: opts.clock.now(),
    paths: livePaths,
  };
  await opts.objectStore.put(
    mirrorKey(opts.vaultId, MIRROR_INDEX_PATH),
    textEncoder.encode(JSON.stringify(indexPayload, null, 2)),
  );
  await opts.localStore.put('meta', META_MIRROR_HASHES_KEY, nextHashes);

  return { writtenPaths, livePaths };
}

/**
 * Sequential compactor and mirror writer (Item 40 / §8).
 *
 * - Runs when > 200 batches have accumulated since the newest manifest or once
 *   per day, while foreground and `PlatformEnv.isWifiOrDesktop()`.
 * - Requires empty outbox for compacted docs.
 * - Compacts docs sequentially one at a time (without polluting NoteStore LRU)
 *   to bound mobile WASM RAM.
 * - Uploads `snapshots/docs/<docId>/<sha256>` create-only (skip if `'exists'`),
 *   writes cumulative manifest `<n>` LAST with `ifNoneMatch` retry, and only
 *   then writes `mirror/<diskPath>` and `mirror/_index.json`.
 * - Skips when read-only. Never deletes bucket objects.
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

  private conditionalPut: boolean | undefined;
  private inFlight: Promise<CompactionResult> | null = null;
  private inFlightForced = false;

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
    this.pluginVersion = opts.pluginVersion ?? '0.2.0';
    this.loroVersion = opts.loroVersion ?? '1.21.1';
    this.batchThreshold = opts.batchThreshold ?? COMPACTION_BATCH_THRESHOLD;
    this.compactionIntervalMs = opts.compactionIntervalMs ?? COMPACTION_INTERVAL_MS;
  }

  async recordBatches(count: number): Promise<void> {
    if (count <= 0) return;
    const prev =
      (await this.localStore.get<number>('meta', META_BATCHES_SINCE_MANIFEST_KEY)) ?? 0;
    await this.localStore.put('meta', META_BATCHES_SINCE_MANIFEST_KEY, prev + count);
  }

  async shouldCompact(): Promise<boolean> {
    if (this.verifier.isReadOnly()) {
      return false;
    }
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
    const force = opts?.force === true;
    if (!force && !(await this.shouldCompact())) {
      return {
        compacted: false,
        reason: 'threshold-not-met',
        compactedDocIds: [],
        mirrorWrittenPaths: [],
      };
    }
    if (this.inFlight) {
      if (!force || this.inFlightForced) {
        return this.inFlight;
      }
      // A non-forced background compaction is in flight; wait for it to settle
      // (preserving single-flight) and then execute a fresh forced pass.
      await this.inFlight.catch(() => undefined);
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

  private async loadConditionalPutSetting(): Promise<boolean> {
    if (this.conditionalPut !== undefined) {
      return this.conditionalPut;
    }
    const saved = await this.localStore.get<boolean>('meta', META_CONDITIONAL_PUT_KEY);
    this.conditionalPut = saved === false ? false : true;
    return this.conditionalPut;
  }

  private async putCreateOnly(
    key: string,
    body: Uint8Array,
  ): Promise<'created' | 'exists'> {
    const useConditional = await this.loadConditionalPutSetting();
    if (useConditional) {
      try {
        return await this.objectStore.put(key, body, { ifNoneMatch: true });
      } catch (err) {
        if (isUnsupportedConditionalPutError(err)) {
          this.conditionalPut = false;
          await this.localStore.put('meta', META_CONDITIONAL_PUT_KEY, false);
        } else {
          throw err;
        }
      }
    }

    if (await this.objectStore.head(key)) {
      return 'exists';
    }
    await this.objectStore.put(key, body);
    return 'created';
  }

  private async currentCoveredVector(): Promise<Record<string, number>> {
    const covered: Record<string, number> = {};

    const ownSeq = (await this.localStore.get<number>('meta', META_LAST_SEQ_KEY)) ?? 0;
    if (ownSeq > 0) {
      covered[this.identity.deviceId] = ownSeq;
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

  private async executeCompaction(
    polledBatchHeaders: readonly PolledBatchHeaderSummary[],
    force: boolean,
  ): Promise<CompactionResult> {
    if (this.vaultId.length === 0) {
      return { compacted: false, reason: 'vault-not-configured', compactedDocIds: [], mirrorWrittenPaths: [] };
    }
    if (this.verifier.isReadOnly()) {
      return { compacted: false, reason: 'read-only', compactedDocIds: [], mirrorWrittenPaths: [] };
    }
    if (!this.platform.isOnline()) {
      return {
        compacted: false,
        reason: force ? 'offline' : 'offline-or-metered',
        compactedDocIds: [],
        mirrorWrittenPaths: [],
      };
    }
    if (!force && !this.platform.isWifiOrDesktop()) {
      return { compacted: false, reason: 'offline-or-metered', compactedDocIds: [], mirrorWrittenPaths: [] };
    }

    // Precondition: vault doc must have no pending outbox entries
    await this.outbox.drain();
    if (await this.outbox.hasPending(VAULT_DOC_ID)) {
      return { compacted: false, reason: 'vault-outbox-pending', compactedDocIds: [], mirrorWrittenPaths: [] };
    }

    // Flush dirty note docs to LocalStore('notes') so sequential reads are current
    await this.noteStore.flush();

    const prevMerged = await loadMergedManifest({
      vaultId: this.vaultId,
      objectStore: this.objectStore,
      verifier: this.verifier,
      logger: this.logger,
    });
    if (this.verifier.isReadOnly()) {
      return { compacted: false, reason: 'read-only', compactedDocIds: [], mirrorWrittenPaths: [] };
    }

    const covered = await this.currentCoveredVector();
    const updatedDocs = new Map<string, ManifestDocEntry>();
    const compactedDocIds: string[] = [];
    const textByDocId = new Map<string, string>();

    // 1. Compact vault doc first
    const vaultSnapshotBytes = this.vault.export('snapshot');
    const vaultHash = sha256Hex(vaultSnapshotBytes);
    const vaultWire = encodeSnapshotEnvelope({
      vaultId: this.vaultId,
      identity: this.identity,
      snapshotBytes: vaultSnapshotBytes,
      createdAt: this.clock.now(),
      pluginVersion: this.pluginVersion,
      loroVersion: this.loroVersion,
    });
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
    const view = computeView(this.vault, fetchedDocs);
    const candidateDocIds = Array.from(fetchedDocs).sort(compareLex);

    for (const docId of candidateDocIds) {
      if (docId === VAULT_DOC_ID) continue;
      if (await this.outbox.hasPending(docId)) {
        // Outbox-empty precondition: skip docs with unuploaded local edits
        continue;
      }

      const storedBytes = await this.localStore.get<Uint8Array>('notes', docId);
      if (!storedBytes || storedBytes.length === 0) {
        continue;
      }

      // Load into a short-lived LoroDoc outside NoteStore LRU so RAM stays bounded to 1 doc
      const tempDoc = new LoroDoc();
      tempDoc.import(storedBytes);
      const snapBytes = tempDoc.export({ mode: 'snapshot' });
      const vvRecord = versionVectorToRecord(tempDoc.version());
      const noteText = tempDoc.getText('text').toString();

      const snapHash = sha256Hex(snapBytes);
      const snapWire = encodeSnapshotEnvelope({
        vaultId: this.vaultId,
        identity: this.identity,
        snapshotBytes: snapBytes,
        createdAt: this.clock.now(),
        pluginVersion: this.pluginVersion,
        loroVersion: this.loroVersion,
      });

      await this.putCreateOnly(snapshotKey(this.vaultId, docId, snapHash), snapWire);

      updatedDocs.set(docId, {
        snapshot: snapHash,
        vv: vvRecord,
        covered,
      });
      compactedDocIds.push(docId);
      textByDocId.set(docId, noteText);
    }

    // 3. Build cumulative manifest and write it LAST with ifNoneMatch retry on <n>
    const manifest = buildCumulativeManifest(prevMerged, updatedDocs, polledBatchHeaders);
    const localHigh =
      (await this.localStore.get<number>('meta', META_LAST_MANIFEST_NUM_KEY)) ?? 0;
    const listedHigh = await this.listHighestOwnManifestNum();
    let manifestNum = Math.max(localHigh, listedHigh) + 1;
    let writtenNum: number | undefined;

    for (let attempt = 0; attempt < MAX_MANIFEST_RETRY_ATTEMPTS; attempt++) {
      const key = manifestKey(this.vaultId, this.identity.deviceId, manifestNum);
      const wire = encodeManifestEnvelope({
        vaultId: this.vaultId,
        identity: this.identity,
        manifestNum,
        manifest,
        createdAt: this.clock.now(),
        pluginVersion: this.pluginVersion,
        loroVersion: this.loroVersion,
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

    await this.localStore.put('meta', META_LAST_MANIFEST_NUM_KEY, writtenNum);
    await this.localStore.put('meta', META_LAST_COMPACTION_AT_KEY, this.clock.now());
    await this.localStore.put('meta', META_BATCHES_SINCE_MANIFEST_KEY, 0);

    // 4. Write plain-markdown mirror/ projection ONLY AFTER manifest succeeds
    const mirrorRes = await writeMirror({
      vaultId: this.vaultId,
      view,
      textByDocId,
      objectStore: this.objectStore,
      localStore: this.localStore,
      clock: this.clock,
    });

    this.logger.info('Compaction complete', {
      manifestNum: writtenNum,
      compactedDocs: compactedDocIds.length,
      mirrorWritten: mirrorRes.writtenPaths.length,
    });

    return {
      compacted: true,
      manifestNum: writtenNum,
      compactedDocIds,
      mirrorWrittenPaths: mirrorRes.writtenPaths,
    };
  }
}
