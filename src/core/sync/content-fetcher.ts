import { LoroDoc } from 'loro-crdt';
import { OpenBlobResult, openBlob } from '../members/crypto';
import { NoteStore } from '../model/note-store';
import { computeView } from '../model/tree-view';
import { VaultModel } from '../model/vault-model';
import { Clock, LocalStore, Logger, ObjectStore, PlatformEnv } from '../ports';
import {
  ManifestDocEntry, R2SyncOptions, createKeyRingReadSession, emitIgnoredManifestWarning,
  loadMergedManifest, textSha256Hex, verifyAndOpenBatch, versionVectorToRecord, vvEqual,
} from './compactor';
import type { SyncWarning } from './diagnostics';
import {
  DecodedEnvelope,
  VAULT_DOC_ID,
  blobKey,
  decodeEnvelope,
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
  sha256Hex,
} from './store-utils';
import { BatchVerifier, READ_ONLY_UPDATE_NOTICE } from './verifier';

export const OFFLINE_FETCH_NOTICE = 'Connect to fetch.';
export const FULL_COPY_CONCURRENCY = 2;
const CONTIGUOUS_ACCEPTED_SEQ_META_KEY = 'contiguousAcceptedSeq';

export type OwnerViewEntries = ReadonlyMap<string, readonly ManifestDocEntry[] | { readonly entries: readonly ManifestDocEntry[] }>;
export interface CheckDivergenceOptions {
  docId: string; doc: LoroDoc; ownerView: OwnerViewEntries | null | undefined;
  vault?: VaultModel; logger?: Logger; onWarning?: (warning: SyncWarning) => void; now?: number;
}
export function checkDivergence(opts: CheckDivergenceOptions): SyncWarning | null {
  if (opts.docId === VAULT_DOC_ID || !opts.ownerView) return null;
  const raw = opts.ownerView.get(opts.docId);
  const entries: readonly ManifestDocEntry[] = !raw ? [] : Array.isArray(raw) ? raw : (raw as { readonly entries: readonly ManifestDocEntry[] }).entries;
  const localVv = entries.length > 0 ? versionVectorToRecord(opts.doc.version()) : null;
  const matching = localVv ? entries.filter((e) => typeof e.textHash === 'string' && e.textHash.length > 0 && vvEqual(localVv, e.vv)) : [];
  if (matching.length === 0) return null;
  const localTextHash = textSha256Hex(opts.doc.getText('text').toString());
  const mismatch = matching.find((e) => e.textHash !== localTextHash);
  if (!mismatch) return null;
  const name = opts.vault?.getTreeNodes().find((n) => n.kind === 'file' && n.docId === opts.docId && n.name.length > 0)?.name ?? opts.docId;
  const warning: SyncWarning = { id: `divergence:${opts.docId}`, kind: 'divergence', message: `This device's copy of \`${name}\` differs from the owner snapshot`, detectedAt: opts.now ?? Date.now() };
  opts.logger?.warn('Note text diverged from owner snapshot', { docId: opts.docId, name, localTextHash, expectedTextHash: mismatch.textHash, snapshot: mismatch.snapshot });
  opts.onWarning?.(warning);
  return warning;
}

export interface DownloadQueueState {
  active: number;
  total: number;
  completed: number;
  running: boolean;
}

export interface FreeUpSpaceResult {
  freed: string[];
  skipped: string[];
}

export interface ContentFetcherNotice {
  kind: 'offline-fetch' | 'fetch-error';
  message: string;
  docId?: string;
  path?: string;
}

export interface ContentFetcherOptions extends R2SyncOptions {
  vaultId: string;
  vault: VaultModel;
  noteStore: NoteStore;
  outbox: Outbox;
  objectStore: ObjectStore;
  localStore: LocalStore;
  platform: PlatformEnv;
  logger: Logger;
  verifier: BatchVerifier;
  getFetchedDocs: () => ReadonlySet<string>;
  markFetched: (docId: string) => void;
  unmarkFetched: (docId: string) => void;
  onViewInvalidated: () => Promise<void>;
  onQueueChange?: (state: DownloadQueueState) => void;
  onNotice?: (notice: ContentFetcherNotice) => void;
  clock?: Clock;
  concurrency?: number;
}

/**
 * On-demand content fetcher, `Keep full copy` background queue, and
 * outbox-guarded `Free up space` (Item 41 / §6 / D2, D4, D5, D6, D7).
 */
export class ContentFetcher {
  private readonly vaultId: string;
  private readonly vault: VaultModel;
  private readonly noteStore: NoteStore;
  private readonly outbox: Outbox;
  private readonly objectStore: ObjectStore;
  private readonly localStore: LocalStore;
  private readonly platform: PlatformEnv;
  private readonly logger: Logger;
  private readonly verifier: BatchVerifier;
  private readonly getFetchedDocs: () => ReadonlySet<string>;
  private readonly markFetched: (docId: string) => void;
  private readonly unmarkFetched: (docId: string) => void;
  private readonly onViewInvalidated: () => Promise<void>;
  private readonly onQueueChange?: (state: DownloadQueueState) => void;
  private readonly onNotice?: (notice: ContentFetcherNotice) => void;
  private readonly clock?: Clock;
  private readonly concurrency: number;
  private readonly r2: R2SyncOptions;

  private readonly inFlightDocs = new Map<string, Promise<boolean>>();
  private readonly inFlightBlobs = new Map<string, Promise<Uint8Array | null>>();
  private readonly blobCache = new Map<string, Uint8Array>();

  private keepFullCopy = false;
  private foreground = true;
  private readonly pendingQueue: string[] = [];
  private readonly queuedSet = new Set<string>();
  private activeWorkers = 0;
  private queueTotal = 0;
  private queueCompleted = 0;

  constructor(opts: ContentFetcherOptions) {
    this.vaultId = opts.vaultId;
    this.vault = opts.vault;
    this.noteStore = opts.noteStore;
    this.outbox = opts.outbox;
    this.objectStore = opts.objectStore;
    this.localStore = opts.localStore;
    this.platform = opts.platform;
    this.logger = opts.logger;
    this.verifier = opts.verifier;
    this.getFetchedDocs = opts.getFetchedDocs;
    this.markFetched = opts.markFetched;
    this.unmarkFetched = opts.unmarkFetched;
    this.onViewInvalidated = opts.onViewInvalidated;
    this.onQueueChange = opts.onQueueChange;
    this.onNotice = opts.onNotice;
    this.clock = opts.clock;
    this.concurrency = Math.max(1, opts.concurrency ?? FULL_COPY_CONCURRENCY);
    this.r2 = opts;
  }

  getQueueState(): DownloadQueueState {
    return {
      active: this.activeWorkers,
      total: this.queueTotal,
      completed: this.queueCompleted,
      running: this.activeWorkers > 0 || (this.keepFullCopy && this.foreground && this.pendingQueue.length > 0),
    };
  }

  private emitQueueState(): void {
    this.onQueueChange?.(this.getQueueState());
  }

  /**
   * Returns a previously fetched blob from memory, or null if not cached.
   */
  getCachedBlob(hash: string): Uint8Array | null {
    const cached = this.blobCache.get(hash);
    return cached ? new Uint8Array(cached) : null;
  }

  /**
   * Downloads `blobs/<hash>` (single-flight per hash).
   */
  async fetchBlob(hash: string): Promise<Uint8Array | null> {
    const cached = this.blobCache.get(hash);
    if (cached) {
      return new Uint8Array(cached);
    }

    const existing = this.inFlightBlobs.get(hash);
    if (existing) {
      return existing;
    }

    if (!this.platform.isOnline()) {
      this.onNotice?.({
        kind: 'offline-fetch',
        message: OFFLINE_FETCH_NOTICE,
      });
      return null;
    }

    const task = (async (): Promise<Uint8Array | null> => {
      const key = blobKey(this.vaultId, hash), bytes = await this.objectStore.get(key);
      if (bytes === null) return null;
      if (!this.r2.getKeyRing) { this.blobCache.set(hash, new Uint8Array(bytes)); return bytes; }
      const ring = this.r2.getKeyRing();
      let opened: OpenBlobResult = ring ? openBlob(ring, bytes, key, hash) : { ok: false, reason: 'no-key' };
      if ('reason' in opened && opened.reason === 'no-key' && this.r2.refreshKeyRing) {
        const refreshed = await this.r2.refreshKeyRing();
        if (refreshed) opened = openBlob(refreshed, bytes, key, hash);
      }
      if ('reason' in opened) { this.logger.warn('Failed to decrypt blob', { hash, key, reason: opened.reason }); return null; }
      this.blobCache.set(hash, new Uint8Array(opened.plaintext));
      return opened.plaintext;
    })();

    this.inFlightBlobs.set(hash, task);
    try {
      return await task;
    } finally {
      if (this.inFlightBlobs.get(hash) === task) {
        this.inFlightBlobs.delete(hash);
      }
    }
  }

  /**
   * Fetches a single doc (markdown note or binary attachment) on demand.
   * Single-flight per `docId`.
   */
  async fetch(docId: string): Promise<boolean> {
    if (this.getFetchedDocs().has(docId)) {
      return true;
    }

    const existing = this.inFlightDocs.get(docId);
    if (existing) {
      return existing;
    }

    if (!this.platform.isOnline()) {
      this.onNotice?.({
        kind: 'offline-fetch',
        docId,
        message: OFFLINE_FETCH_NOTICE,
      });
      return false;
    }

    if (this.verifier.isReadOnly()) {
      return false;
    }

    const task = this.executeFetch(docId);
    this.inFlightDocs.set(docId, task);
    try {
      return await task;
    } finally {
      if (this.inFlightDocs.get(docId) === task) {
        this.inFlightDocs.delete(docId);
      }
    }
  }

  private async executeFetch(docId: string): Promise<boolean> {
    try {
      const reg = this.vault.getRegistryEntry(docId);

      // Binary attachment fetch
      if (reg && reg.kind === 'binary') {
        if (!reg.blobHash) {
          this.markFetched(docId);
          await this.onViewInvalidated();
          return true;
        }
        const blob = await this.fetchBlob(reg.blobHash);
        if (blob === null) {
          return false;
        }
        this.markFetched(docId);
        await this.onViewInvalidated();
        return true;
      }

      // Markdown note fetch:
      // 1. Load merged manifest to locate snapshot(s) and `covered` vector
      const memberState = this.r2.getMemberState?.() ?? null, adoptedCutoffs = this.r2.getAdoptedCutoffs?.() ?? {};
      const allowedSigners = memberState ? memberState.owners : undefined;
      const ringSession = this.r2.getKeyRing ? createKeyRingReadSession(this.r2.getKeyRing, this.r2.refreshKeyRing) : null;
      const merged = await loadMergedManifest({
        vaultId: this.vaultId,
        objectStore: this.objectStore,
        verifier: this.verifier,
        logger: this.logger,
        ...(ringSession ? { getKeyRing: ringSession.getKeyRing, refreshKeyRing: ringSession.refreshOnce } : {}),
        ...(allowedSigners ? { allowedSigners, onIgnoredManifest: (d) => emitIgnoredManifestWarning(d, memberState, this.r2.onWarning, this.clock?.now() ?? Date.now()) } : {}),
      });
      this.r2.onOwnerViewUpdated?.(merged, merged.lastOwnerSnapshotAt);
      if (this.verifier.isReadOnly()) {
        return false;
      }

      const docManifest = merged.get(docId);
      const covered: Record<string, number> = docManifest?.covered ?? {};
      const snapshotsToImport: Uint8Array[] = [];

      if (docManifest) {
        for (const entry of docManifest.entries) {
          const snapKey = snapshotKey(this.vaultId, docId, entry.snapshot);
          const wire = await this.objectStore.get(snapKey);
          if (wire === null) {
            this.logger.warn('Note snapshot referenced by manifest missing', { docId, snapKey });
            if (memberState !== null) return false;
            continue;
          }
          if (allowedSigners && sha256Hex(wire) !== entry.snapshot) { this.verifier.reportInvalidBatch(snapKey, 'snapshot wire hash mismatch'); return false; }
          let decoded: DecodedEnvelope;
          try {
            decoded = decodeEnvelope(wire);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.verifier.reportInvalidBatch(snapKey, `snapshot decode failed: ${msg}`);
            if (memberState !== null) return false;
            continue;
          }
          const vRes = verifyEnvelope(decoded);
          if (vRes === 'unsupported') {
            this.verifier.enterReadOnly(READ_ONLY_UPDATE_NOTICE);
            return false;
          }
          if (vRes !== 'ok') {
            this.verifier.reportInvalidBatch(snapKey, vRes.invalid);
            if (memberState !== null) return false;
            continue;
          }
          if (decoded.header.kind !== 'snapshot' || decoded.header.vaultId !== this.vaultId) {
            this.verifier.reportInvalidBatch(snapKey, 'snapshot header mismatch');
            if (memberState !== null) return false;
            continue;
          }
          if (allowedSigners && !allowedSigners.has(decoded.header.deviceId)) { this.verifier.reportInvalidBatch(snapKey, 'snapshot signer is not an owner'); return false; }
          const snapBytes = ringSession
            ? await ringSession.openOrReport(decoded, snapKey, 'snapshot', this.verifier, this.logger)
            : decoded.payload;
          if (snapBytes === null) return false;
          snapshotsToImport.push(snapBytes);
        }
      }

      // 2. Collect tail batches using `docBatches` inverted index for polled
      //    devices, falling back to `covered[deviceId] ?? 0` for unindexed devices.
      const docBatches =
        (await this.localStore.get<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY)) ?? {};
      const indexedRefs = docBatches[docId] ?? [];
      const contiguousMap = memberState ? ((await this.localStore.get<Record<string, number>>('meta', CONTIGUOUS_ACCEPTED_SEQ_META_KEY)) ?? {}) : null;
      const polledDevices = new Set<string>(
        memberState ? [] : ((await this.localStore.get<string[]>('meta', POLLER_DEVICES_META_KEY)) ?? []),
      );

      const updatesBase = `${this.vaultId}/updates/`;
      const updatePrefixes = memberState ? [] : await listAllPrefixes(this.objectStore, updatesBase);
      const allDeviceIds = new Set<string>(memberState ? memberState.knownDevices.keys() : []);
      for (const prefix of updatePrefixes) {
        const devId = extractSegmentAfterPrefix(updatesBase, prefix);
        if (devId) allDeviceIds.add(devId);
      }
      if (!memberState) {
        for (const ref of indexedRefs) {
          allDeviceIds.add(ref.deviceId);
        }
      }

      const keysToDownload: Array<{ devId: string; key: string; indexAllParts: boolean }> = [];
      const scannedFloorByDevice = new Map<string, number>();

      for (const devId of Array.from(allDeviceIds).sort(compareLex)) {
        const coveredSeq = covered[devId] ?? 0;
        const cSeq = contiguousMap?.[devId];
        const contiguousSeq = typeof cSeq === 'number' && Number.isInteger(cSeq) && cSeq > 0 ? cSeq : undefined;
        const cursorKey =
          memberState || polledDevices.has(devId)
            ? await this.localStore.get<string>('meta', pollerCursorMetaKey(devId))
            : undefined;
        const hasPollerCursor = contiguousSeq !== undefined || cursorKey !== undefined;

        if (hasPollerCursor) {
          const storedIndexedFrom = await this.localStore.get<number>(
            'meta',
            pollerIndexedFromMetaKey(devId),
          );
          let cursorSeq: number | undefined = contiguousSeq;
          if (cursorKey !== undefined) {
            try {
              const p = parseSeq(cursorKey); cursorSeq = cursorSeq !== undefined ? Math.max(cursorSeq, p) : p;
            } catch { /* ignore */ }
          }

          const matchingSeqs = indexedRefs
            .filter((r) => r.deviceId === devId && r.seq > coveredSeq)
            .map((r) => r.seq)
            .sort((a, b) => a - b);

          // Determine if there is an unindexed gap `(coveredSeq, gapUpperSeq]`
          // skipped by `catchUpVault()` (or by a pre-fix device whose
          // `indexedFrom` was not yet persisted when a note has no manifest
          // snapshot and no indexed batches).
          let gapUpperSeq: number | undefined;
          if (storedIndexedFrom !== undefined) {
            if (coveredSeq < storedIndexedFrom) {
              gapUpperSeq = storedIndexedFrom;
            }
          } else if (
            !docManifest &&
            matchingSeqs.length === 0 &&
            cursorSeq !== undefined &&
            coveredSeq < cursorSeq
          ) {
            gapUpperSeq = cursorSeq;
          }

          const seenKeys = new Set<string>();
          if (gapUpperSeq !== undefined) {
            const startAfter =
              coveredSeq > 0 ? updateKey(this.vaultId, devId, coveredSeq) : undefined;
            const gapKeys = await listAllKeys(
              this.objectStore,
              `${this.vaultId}/updates/${devId}/`,
              startAfter,
            );
            for (const key of gapKeys) {
              let seq: number | undefined;
              try {
                seq = parseSeq(key);
              } catch {
                seq = undefined;
              }
              if (seq !== undefined && seq > gapUpperSeq) {
                continue;
              }
              seenKeys.add(key);
              keysToDownload.push({ devId, key, indexAllParts: true });
            }
            scannedFloorByDevice.set(devId, coveredSeq);
          }

          // Use inverted batch index for the indexed range above `gapUpperSeq` (or `coveredSeq`)
          const indexedLowerBound = Math.max(coveredSeq, gapUpperSeq ?? 0);
          const uniqueSeqs = Array.from(
            new Set(matchingSeqs.filter((seq) => seq > indexedLowerBound)),
          );
          for (const seq of uniqueSeqs) {
            const key = updateKey(this.vaultId, devId, seq);
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              keysToDownload.push({ devId, key, indexAllParts: false });
            }
          }
        } else {
          // Fallback for unindexed/new device: list batches after covered[devId] ?? 0
          const startAfter =
            coveredSeq > 0 ? updateKey(this.vaultId, devId, coveredSeq) : undefined;
          const devKeys = await listAllKeys(
            this.objectStore,
            `${this.vaultId}/updates/${devId}/`,
            startAfter,
          );
          for (const key of devKeys) {
            keysToDownload.push({ devId, key, indexAllParts: true });
          }
        }
      }

      const tailPartsToImport: Uint8Array[] = [];
      let docBatchesDirty = false;
      const incompleteGapDevices = new Set<string>();

      for (const { devId, key, indexAllParts } of keysToDownload) {
        if (this.verifier.isReadOnly()) {
          return false;
        }
        const wire = await this.objectStore.get(key);
        if (wire === null) {
          if (indexAllParts) {
            incompleteGapDevices.add(devId);
          }
          continue;
        }

        let decoded: DecodedEnvelope;
        try {
          decoded = decodeEnvelope(wire);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.verifier.reportInvalidBatch(key, `envelope decode failed: ${msg}`);
          continue;
        }

        const vRes = await verifyAndOpenBatch({
          decoded, key, vaultId: this.vaultId, deviceId: devId,
          verifier: this.verifier, logger: this.logger, memberState, adoptedCutoffs, ringSession,
        });
        if (vRes === 'unsupported') return false;
        if (vRes.status !== 'ok') {
          if (indexAllParts && vRes.reason === 'no-key') incompleteGapDevices.add(devId);
          continue;
        }

        let batchSeq: number | undefined;
        if (typeof decoded.header.seq === 'number' && Number.isInteger(decoded.header.seq)) {
          batchSeq = decoded.header.seq;
        } else {
          try {
            batchSeq = parseSeq(key);
          } catch {
            batchSeq = undefined;
          }
        }

        for (const part of decoded.header.parts ?? []) {
          if (indexAllParts && batchSeq !== undefined) {
            const list = docBatches[part.docId] ? [...docBatches[part.docId]] : [];
            if (!list.some((r) => r.deviceId === devId && r.seq === batchSeq)) {
              list.push({ deviceId: devId, seq: batchSeq });
              docBatches[part.docId] = list;
              docBatchesDirty = true;
            }
          }
          if (part.docId === docId && part.length > 0) {
            tailPartsToImport.push(vRes.plaintext.subarray(part.offset, part.offset + part.length));
          }
        }
      }

      // Lower `poller:indexedFrom:<devId>` for any gap scan that completed cleanly
      for (const [devId, floor] of scannedFloorByDevice.entries()) {
        if (incompleteGapDevices.has(devId)) {
          continue;
        }
        const indexedFromKey = pollerIndexedFromMetaKey(devId);
        const prevFloor = await this.localStore.get<number>('meta', indexedFromKey);
        const nextFloor = prevFloor === undefined ? floor : Math.min(prevFloor, floor);
        await this.localStore.put('meta', indexedFromKey, nextFloor);
      }

      // 3. Prune covered `docBatches` entries as manifests advance
      const currentDocRefs = docBatches[docId] ?? [];
      if (currentDocRefs.length > 0 && Object.keys(covered).length > 0) {
        const remaining = currentDocRefs.filter((r) => r.seq > (covered[r.deviceId] ?? 0));
        if (remaining.length !== currentDocRefs.length) {
          if (remaining.length === 0) {
            delete docBatches[docId];
          } else {
            docBatches[docId] = remaining;
          }
          docBatchesDirty = true;
        }
      }
      if (docBatchesDirty) {
        await this.localStore.put('meta', DOC_BATCHES_META_KEY, docBatches);
      }

      // 4. Import snapshots + tail parts into NoteStore and flush
      const allBatches = [...snapshotsToImport, ...tailPartsToImport];
      if (allBatches.length > 0) {
        await this.noteStore.importBatch(docId, allBatches);
      }
      const fetchedDoc = await this.noteStore.get(docId);
      await this.noteStore.flush();
      checkDivergence({ docId, doc: fetchedDoc, ownerView: merged, vault: this.vault, logger: this.logger, onWarning: this.r2.onWarning, now: this.clock?.now() ?? Date.now() });

      // 5. Mark fetched and let DiskBridge replace the placeholder safely
      this.markFetched(docId);
      await this.onViewInvalidated();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error('Failed to fetch doc', { docId, error: msg });
      this.onNotice?.({
        kind: 'fetch-error',
        docId,
        message: `Failed to fetch note: ${msg}`,
      });
      return false;
    }
  }

  /**
   * Enables or disables `Keep full copy` background fetching (D5).
   */
  setKeepFullCopy(enabled: boolean): void {
    this.keepFullCopy = enabled;
    if (enabled) {
      this.enqueueUnfetched();
    } else {
      this.pendingQueue.length = 0;
      this.queuedSet.clear();
      if (this.activeWorkers === 0) {
        this.queueTotal = 0;
        this.queueCompleted = 0;
      }
      this.emitQueueState();
    }
  }

  onAppForeground(): void {
    this.foreground = true;
    if (this.keepFullCopy) {
      this.enqueueUnfetched();
    }
  }

  onAppBackground(): void {
    this.foreground = false;
    this.emitQueueState();
  }

  /**
   * Scans the current view for unfetched docs and enqueues them when
   * `Keep full copy` is active in the foreground.
   */
  enqueueUnfetched(): void {
    if (!this.keepFullCopy) {
      return;
    }

    const view = computeView(this.vault, this.getFetchedDocs());
    let added = 0;
    for (const entry of view.entries.values()) {
      if (entry.fetched) continue;
      if (this.queuedSet.has(entry.docId) || this.inFlightDocs.has(entry.docId)) {
        continue;
      }
      this.queuedSet.add(entry.docId);
      this.pendingQueue.push(entry.docId);
      added += 1;
    }

    if (added > 0) {
      if (this.activeWorkers === 0 && this.queueCompleted === this.queueTotal) {
        this.queueTotal = added;
        this.queueCompleted = 0;
      } else {
        this.queueTotal += added;
      }
    }

    this.pumpQueue();
  }

  /**
   * Waits for the currently queued `Keep full copy` downloads to finish.
   */
  async waitForQueueIdle(): Promise<void> {
    while (
      this.activeWorkers > 0 ||
      (this.keepFullCopy &&
        this.foreground &&
        this.platform.isOnline() &&
        !this.verifier.isReadOnly() &&
        this.pendingQueue.length > 0)
    ) {
      const active = Array.from(this.inFlightDocs.values());
      if (active.length > 0) {
        await Promise.allSettled(active);
      } else {
        await Promise.resolve();
      }
    }
  }

  private pumpQueue(): void {
    if (
      !this.keepFullCopy ||
      !this.foreground ||
      !this.platform.isOnline() ||
      this.verifier.isReadOnly()
    ) {
      this.emitQueueState();
      return;
    }

    while (this.activeWorkers < this.concurrency && this.pendingQueue.length > 0) {
      const docId = this.pendingQueue.shift()!;
      this.queuedSet.delete(docId);

      if (this.getFetchedDocs().has(docId)) {
        this.queueCompleted += 1;
        continue;
      }

      this.activeWorkers += 1;
      this.emitQueueState();

      void this.fetch(docId)
        .catch(() => false)
        .finally(() => {
          this.activeWorkers -= 1;
          this.queueCompleted += 1;
          this.emitQueueState();
          this.pumpQueue();
        });
    }

    this.emitQueueState();
  }

  /**
   * Outbox-guarded `Free up space` (D6):
   * For each `docId`, checks `!outbox.hasPending(docId)`. Pending docs are
   * skipped and listed; safe docs are dropped from `LocalStore('notes')` and
   * replaced with deterministic placeholders via `DiskBridge`.
   */
  async freeUpSpace(docIds: readonly string[]): Promise<FreeUpSpaceResult> {
    await this.outbox.drain();

    const freed: string[] = [];
    const skipped: string[] = [];

    for (const docId of docIds) {
      if (await this.outbox.hasPending(docId)) {
        skipped.push(docId);
        continue;
      }
      await this.noteStore.drop(docId);
      this.unmarkFetched(docId);
      freed.push(docId);
    }

    if (freed.length > 0) {
      await this.onViewInvalidated();
    }

    return { freed, skipped };
  }
}
