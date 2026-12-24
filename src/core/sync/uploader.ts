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
import { BackupStatusObservable } from './diagnostics';
import {
  BatchPart,
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  blobKey,
  encodeEnvelope,
  parseSeq,
  updateKey,
} from './envelope';
import { Outbox, OutboxEntry } from './outbox';

export const IDLE_UPLOAD_DELAY_MS = 10_000;
export const MAX_UPLOAD_DELAY_MS = 60_000;
export const META_LAST_SEQ_KEY = 'uploader:lastSeq';
export const META_CONDITIONAL_PUT_KEY = 'uploader:conditionalPut';

const MAX_SEQ_RETRY_ATTEMPTS = 8;
const NOTICE_RATE_LIMIT_MS = 60_000;

export interface UploaderNotice {
  kind: 'upload-error';
  message: string;
}

export interface UploaderOptions {
  vaultId: string;
  identity: DeviceIdentity;
  vault: VaultModel;
  outbox: Outbox;
  objectStore: ObjectStore;
  localStore: LocalStore;
  platform: PlatformEnv;
  clock: Clock;
  logger: Logger;
  status: BackupStatusObservable;
  pluginVersion?: string;
  loroVersion?: string;
  idleDelayMs?: number;
  maxDelayMs?: number;
  isReadOnly?: () => boolean;
  onBeforeOutboxRemove?: () => Promise<void>;
  onNotice?: (notice: UploaderNotice) => void;
}

export interface UploadResult {
  uploaded: boolean;
  seq?: number;
  entryCount: number;
  blobCount: number;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function isUnsupportedConditionalPutError(err: unknown): boolean {
  return (
    err instanceof ObjectStoreError &&
    err.op === 'put' &&
    (err.status === 501 || err.status === 400)
  );
}

/**
 * Create-only bucket uploader (G1, G2, G5 / §7, §8, §9).
 *
 * - Cadence: 10 s after last edit, ≤ 60 s during continuous typing, immediate
 *   flush on background and on startup when outbox is non-empty.
 * - Coalesces `vault.incrementLastEdit` once per modified doc right before
 *   packing a batch so the vault-doc update rides in the same batch.
 * - Uploads staged binary blobs (`blobs/<sha256>`) create-only before the batch.
 * - Uses `If-None-Match: *` with lazy `HEAD`+`PUT` fallback on `501`/`400` and
 *   relist+retry on `'exists'` (`412`).
 * - Deletes outbox entries only after confirmed `PUT`.
 */
export class Uploader {
  private readonly vaultId: string;
  private readonly identity: DeviceIdentity;
  private readonly vault: VaultModel;
  private readonly outbox: Outbox;
  private readonly objectStore: ObjectStore;
  private readonly localStore: LocalStore;
  private readonly platform: PlatformEnv;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly status: BackupStatusObservable;
  private readonly pluginVersion: string;
  private readonly loroVersion: string;
  private readonly idleDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly isReadOnly: () => boolean;
  private readonly onBeforeOutboxRemove?: () => Promise<void>;
  private readonly onNotice?: (notice: UploaderNotice) => void;

  private idleTimer: unknown = null;
  private maxTimer: unknown = null;
  private seqInitialized = false;
  private highWaterSeq = 0;
  private conditionalPut: boolean | undefined;
  private inFlightFlush: Promise<UploadResult> | null = null;
  private flushRequestedWhileBusy = false;
  private readonly lastNoticeAtByKey = new Map<string, number>();

  constructor(opts: UploaderOptions) {
    this.vaultId = opts.vaultId;
    this.identity = opts.identity;
    this.vault = opts.vault;
    this.outbox = opts.outbox;
    this.objectStore = opts.objectStore;
    this.localStore = opts.localStore;
    this.platform = opts.platform;
    this.clock = opts.clock;
    this.logger = opts.logger;
    this.status = opts.status;
    this.pluginVersion = opts.pluginVersion ?? '0.2.0';
    this.loroVersion = opts.loroVersion ?? '1.21.1';
    this.idleDelayMs = opts.idleDelayMs ?? IDLE_UPLOAD_DELAY_MS;
    this.maxDelayMs = opts.maxDelayMs ?? MAX_UPLOAD_DELAY_MS;
    this.isReadOnly = opts.isReadOnly ?? (() => false);
    this.onBeforeOutboxRemove = opts.onBeforeOutboxRemove;
    this.onNotice = opts.onNotice;
  }

  private clearTimers(): void {
    if (this.idleTimer !== null) {
      this.clock.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.maxTimer !== null) {
      this.clock.clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
  }

  private emitRateLimitedError(rateKey: string, message: string): void {
    const now = this.clock.now();
    const prev = this.lastNoticeAtByKey.get(rateKey);
    if (prev !== undefined && now - prev < NOTICE_RATE_LIMIT_MS) {
      return;
    }
    this.lastNoticeAtByKey.set(rateKey, now);
    this.onNotice?.({ kind: 'upload-error', message });
  }

  private async refreshPendingStatus(): Promise<void> {
    const [pending, oldestPendingAt] = await Promise.all([
      this.outbox.count(),
      this.outbox.oldestAt(),
    ]);
    this.status.update({ pending, oldestPendingAt });
  }

  /**
   * Starts the uploader. If the outbox already contains pending entries from a
   * previous session or crash (CUJ 5), flushes immediately.
   */
  async start(): Promise<void> {
    await this.outbox.drain();
    await this.refreshPendingStatus();
    const pending = await this.outbox.count();
    if (pending > 0) {
      await this.flushNow();
    }
  }

  stop(): void {
    this.clearTimers();
  }

  /**
   * Schedules a debounced upload (10 s idle / 60 s max) after a local edit.
   */
  notifyLocalChange(): void {
    void this.refreshPendingStatus();

    if (this.idleTimer !== null) {
      this.clock.clearTimeout(this.idleTimer);
    }
    this.idleTimer = this.clock.setTimeout(() => {
      this.idleTimer = null;
      if (this.maxTimer !== null) {
        this.clock.clearTimeout(this.maxTimer);
        this.maxTimer = null;
      }
      void this.flushNow();
    }, this.idleDelayMs);

    if (this.maxTimer === null) {
      this.maxTimer = this.clock.setTimeout(() => {
        this.maxTimer = null;
        if (this.idleTimer !== null) {
          this.clock.clearTimeout(this.idleTimer);
          this.idleTimer = null;
        }
        void this.flushNow();
      }, this.maxDelayMs);
    }
  }

  /**
   * Flushes any pending outbox entries immediately when app backgrounds.
   */
  async onAppBackground(): Promise<UploadResult> {
    this.clearTimers();
    return this.flushNow();
  }

  /**
   * Immediately flushes all pending outbox entries into a signed batch.
   * Single-flight: concurrent calls coalesce cleanly.
   */
  async flushNow(): Promise<UploadResult> {
    this.clearTimers();

    if (this.inFlightFlush) {
      this.flushRequestedWhileBusy = true;
      return this.inFlightFlush;
    }

    const run = this.executeFlush();
    this.inFlightFlush = run;
    try {
      const result = await run;
      if (this.flushRequestedWhileBusy) {
        this.flushRequestedWhileBusy = false;
        const remaining = await this.outbox.count();
        if (remaining > 0) {
          this.inFlightFlush = null;
          return this.flushNow();
        }
      }
      return result;
    } finally {
      if (this.inFlightFlush === run) {
        this.inFlightFlush = null;
      }
    }
  }

  private async loadConditionalPutSetting(): Promise<boolean> {
    if (this.conditionalPut !== undefined) {
      return this.conditionalPut;
    }
    const saved = await this.localStore.get<boolean>('meta', META_CONDITIONAL_PUT_KEY);
    this.conditionalPut = saved === false ? false : true;
    return this.conditionalPut;
  }

  private async listHighestOwnSeq(): Promise<number> {
    const prefix = `${this.vaultId}/updates/${this.identity.deviceId}/`;
    let highest = 0;
    let startAfter: string | undefined;

    for (;;) {
      const page = await this.objectStore.list(prefix, { startAfter });
      let lastKey: string | undefined;
      for (const key of page.keys) {
        if (!lastKey || key > lastKey) {
          lastKey = key;
        }
        try {
          const seq = parseSeq(key);
          if (seq > highest) {
            highest = seq;
          }
        } catch {
          // Ignore non-sequence keys under prefix
        }
      }
      if (!page.truncated || !lastKey || lastKey === startAfter) {
        break;
      }
      startAfter = lastKey;
    }

    return highest;
  }

  private async ensureSeqInitialized(): Promise<void> {
    if (this.seqInitialized) {
      return;
    }
    const localHigh = (await this.localStore.get<number>('meta', META_LAST_SEQ_KEY)) ?? 0;
    const listedHigh = await this.listHighestOwnSeq();
    this.highWaterSeq = Math.max(
      Number.isFinite(localHigh) ? localHigh : 0,
      listedHigh,
    );
    this.seqInitialized = true;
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
          this.logger.warn('Bucket rejected If-None-Match; falling back to HEAD + PUT', {
            status: err instanceof ObjectStoreError ? err.status : undefined,
          });
        } else {
          throw err;
        }
      }
    }

    // Fallback path: HEAD before plain PUT
    const exists = await this.objectStore.head(key);
    if (exists) {
      return 'exists';
    }
    await this.objectStore.put(key, body);
    return 'created';
  }

  private async uploadStagedBlobs(entries: OutboxEntry[]): Promise<number> {
    const uniqueBlobs = new Map<string, Uint8Array>();
    for (const entry of entries) {
      if (entry.blobHash && entry.blobBytes && !uniqueBlobs.has(entry.blobHash)) {
        uniqueBlobs.set(entry.blobHash, entry.blobBytes);
      }
    }

    let uploadedCount = 0;
    for (const [hash, bytes] of uniqueBlobs.entries()) {
      const key = blobKey(this.vaultId, hash);
      const exists = await this.objectStore.head(key);
      if (exists) {
        continue;
      }
      const res = await this.putCreateOnly(key, bytes);
      if (res === 'created') {
        uploadedCount += 1;
      }
    }
    return uploadedCount;
  }

  private packBatch(
    entries: OutboxEntry[],
    seq: number,
  ): { wire: Uint8Array; parts: BatchPart[] } {
    const sorted = [...entries].sort((a, b) => {
      const docCmp = compareLex(a.docId, b.docId);
      if (docCmp !== 0) return docCmp;
      return compareLex(a.id, b.id);
    });

    const parts: BatchPart[] = [];
    let totalBytes = 0;
    for (const entry of sorted) {
      if (entry.bytes.length === 0) {
        continue;
      }
      parts.push({
        docId: entry.docId,
        offset: totalBytes,
        length: entry.bytes.length,
      });
      totalBytes += entry.bytes.length;
    }

    const payload = new Uint8Array(totalBytes);
    let offset = 0;
    for (const entry of sorted) {
      if (entry.bytes.length === 0) {
        continue;
      }
      payload.set(entry.bytes, offset);
      offset += entry.bytes.length;
    }

    const wire = encodeEnvelope(
      {
        kind: 'batch',
        formatVersion: FORMAT_VERSION,
        minReaderVersion: MIN_READER_VERSION,
        pluginVersion: this.pluginVersion,
        loroVersion: this.loroVersion,
        encrypted: false,
        vaultId: this.vaultId,
        deviceId: this.identity.deviceId,
        publicKey: this.identity.publicKey,
        seq,
        createdAt: this.clock.now(),
        parts,
      },
      payload,
      (bytes) => this.identity.sign(bytes),
    );

    return { wire, parts };
  }

  private async executeFlush(): Promise<UploadResult> {
    if (this.isReadOnly()) {
      this.logger.warn('Skipping upload while in read-only mode');
      await this.refreshPendingStatus();
      return { uploaded: false, entryCount: 0, blobCount: 0 };
    }

    await this.outbox.drain();
    const initialEntries = await this.outbox.peekAll();
    if (initialEntries.length === 0) {
      await this.refreshPendingStatus();
      return { uploaded: false, entryCount: 0, blobCount: 0 };
    }

    if (!this.platform.isOnline()) {
      await this.refreshPendingStatus();
      return { uploaded: false, entryCount: 0, blobCount: 0 };
    }

    try {
      await this.ensureSeqInitialized();

      // Right before packing a batch: increment vault.lastEdit once per
      // modified note doc so the vault-doc update coalesces into this batch.
      const modifiedDocIds = new Set<string>();
      for (const entry of initialEntries) {
        if (entry.docId !== VAULT_DOC_ID && this.vault.hasDocId(entry.docId)) {
          modifiedDocIds.add(entry.docId);
        }
      }
      const sortedModifiedDocs = Array.from(modifiedDocIds).sort(compareLex);
      for (const docId of sortedModifiedDocs) {
        this.vault.incrementLastEdit(docId, this.identity.deviceId);
      }

      await this.outbox.drain();
      const entries = await this.outbox.peekAll();
      if (entries.length === 0) {
        await this.refreshPendingStatus();
        return { uploaded: false, entryCount: 0, blobCount: 0 };
      }

      const blobCount = await this.uploadStagedBlobs(entries);

      const nonEmptyCrdtEntries = entries.filter((e) => e.bytes.length > 0);
      if (nonEmptyCrdtEntries.length === 0) {
        await this.outbox.remove(entries.map((e) => e.id));
        const [pending, oldestPendingAt] = await Promise.all([
          this.outbox.count(),
          this.outbox.oldestAt(),
        ]);
        this.status.update({
          lastConfirmedUploadAt: this.clock.now(),
          pending,
          oldestPendingAt,
          lastError: null,
        });
        return { uploaded: true, entryCount: entries.length, blobCount };
      }

      let seq = this.highWaterSeq + 1;
      let uploadedSeq: number | undefined;

      for (let attempt = 0; attempt < MAX_SEQ_RETRY_ATTEMPTS; attempt++) {
        const key = updateKey(this.vaultId, this.identity.deviceId, seq);
        const { wire } = this.packBatch(entries, seq);
        const result = await this.putCreateOnly(key, wire);

        if (result === 'created') {
          uploadedSeq = seq;
          break;
        }

        // 412 / 'exists': relist own prefix and retry with next seq
        this.logger.warn('Batch key already exists; relisting own prefix to advance seq', {
          seq,
        });
        const listedHigh = await this.listHighestOwnSeq();
        this.highWaterSeq = Math.max(seq, listedHigh);
        seq = this.highWaterSeq + 1;
      }

      if (uploadedSeq === undefined) {
        throw new ObjectStoreError(
          'put',
          412,
          `Exhausted ${MAX_SEQ_RETRY_ATTEMPTS} retries advancing upload sequence number`,
        );
      }

      this.highWaterSeq = uploadedSeq;
      await this.localStore.put('meta', META_LAST_SEQ_KEY, uploadedSeq);

      // Flush local model state before removing outbox entries so a crash
      // immediately after upload never loses ops between outbox and LocalStore.
      await this.onBeforeOutboxRemove?.();

      // Remove outbox entries ONLY after confirmed PUT (G5 / §9)
      await this.outbox.remove(entries.map((e) => e.id));

      const [pending, oldestPendingAt] = await Promise.all([
        this.outbox.count(),
        this.outbox.oldestAt(),
      ]);
      this.status.update({
        lastConfirmedUploadAt: this.clock.now(),
        pending,
        oldestPendingAt,
        lastError: null,
      });

      this.logger.debug('Uploaded batch', {
        seq: uploadedSeq,
        entryCount: entries.length,
        blobCount,
      });

      return {
        uploaded: true,
        seq: uploadedSeq,
        entryCount: entries.length,
        blobCount,
      };
    } catch (err) {
      const statusSuffix =
        err instanceof ObjectStoreError && err.status !== undefined
          ? ` (HTTP ${err.status})`
          : '';
      const message = err instanceof Error ? err.message : String(err);
      const errorText = `Upload failed${statusSuffix}: ${message}`;

      this.logger.error('Upload failed', {
        op: err instanceof ObjectStoreError ? err.op : 'put',
        status: err instanceof ObjectStoreError ? err.status : undefined,
        error: message,
      });

      const [pending, oldestPendingAt] = await Promise.all([
        this.outbox.count(),
        this.outbox.oldestAt(),
      ]);
      this.status.update({
        pending,
        oldestPendingAt,
        lastError: errorText,
      });
      this.emitRateLimitedError(
        `upload:${err instanceof ObjectStoreError ? err.status ?? err.op : 'error'}`,
        errorText,
      );

      return { uploaded: false, entryCount: 0, blobCount: 0 };
    }
  }
}
