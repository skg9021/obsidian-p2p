import { KeyRing, dataKey, sealBlob, sealPayload } from '../members/crypto';
import { VaultModel } from '../model/vault-model';
import {
  Clock,
  LocalStore,
  Logger,
  ObjectStore,
  ObjectStoreError,
  PlatformEnv,
  Random,
} from '../ports';
import { DeviceIdentity } from './device-identity';
import { BackupStatusObservable, SyncHaltedReason } from './diagnostics';
import {
  BatchPart,
  EnvelopeHeader,
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  blobKey,
  encodeEnvelope,
  parseSeq,
  updateKey,
} from './envelope';
import { Outbox, OutboxEntry } from './outbox';
import {
  META_CONDITIONAL_PUT_KEY,
  compareLex,
  isUnsupportedConditionalPutError,
  listAllKeys,
  putCreateOnly,
} from './store-utils';

export { META_CONDITIONAL_PUT_KEY, isUnsupportedConditionalPutError };

export const IDLE_UPLOAD_DELAY_MS = 10_000;
export const MAX_UPLOAD_DELAY_MS = 60_000;
export const META_LAST_SEQ_KEY = 'uploader:lastSeq';
export const MAX_BRIDGE_KS_PER_BATCH = 64;

const MAX_SEQ_RETRY_ATTEMPTS = 8;
const NOTICE_RATE_LIMIT_MS = 60_000;

export interface UploadHeartbeatOptions { adopts?: Record<string, number>; }
type ActiveEncryption = { mode: 'plaintext'; epoch: number } | { mode: 'encrypted'; epoch: number; key: Uint8Array };
type ResolvedEncryption = ActiveEncryption | { mode: 'paused' };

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
  random?: Random;
  getMemberHeads?: () => string[];
  getKeyRing?: () => KeyRing | null;
  getCurrentEpoch?: () => number;
  onSyncHalted?: (reason: SyncHaltedReason) => void;
}

export interface UploadResult {
  uploaded: boolean;
  seq?: number;
  entryCount: number;
  blobCount: number;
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
  private readonly random?: Random;
  private readonly getMemberHeads?: () => string[];
  private readonly getKeyRing?: () => KeyRing | null;
  private readonly getCurrentEpoch?: () => number;
  private readonly onSyncHalted?: (reason: SyncHaltedReason) => void;

  private idleTimer: unknown = null;
  private maxTimer: unknown = null;
  private seqInitialized = false;
  private highWaterSeq = 0;
  private readonly conditionalPutState: { conditionalPut?: boolean } = {};
  private uploadLock: Promise<void> = Promise.resolve();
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
    this.pluginVersion = opts.pluginVersion ?? '0.3.0';
    this.loroVersion = opts.loroVersion ?? '1.21.1';
    this.idleDelayMs = opts.idleDelayMs ?? IDLE_UPLOAD_DELAY_MS;
    this.maxDelayMs = opts.maxDelayMs ?? MAX_UPLOAD_DELAY_MS;
    this.isReadOnly = opts.isReadOnly ?? (() => false);
    this.onBeforeOutboxRemove = opts.onBeforeOutboxRemove;
    this.onNotice = opts.onNotice;
    this.random = opts.random;
    this.getMemberHeads = opts.getMemberHeads;
    this.getKeyRing = opts.getKeyRing;
    this.getCurrentEpoch = opts.getCurrentEpoch;
    this.onSyncHalted = opts.onSyncHalted;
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
    this.flushRequestedWhileBusy = false;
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

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.uploadLock;
    let release!: () => void;
    this.uploadLock = new Promise<void>((resolve) => { release = resolve; });
    return prev.then(fn).finally(release);
  }

  /**
   * Immediately flushes all pending outbox entries into one or more signed batches.
   * Single-flight: concurrent calls coalesce cleanly.
   */
  async flushNow(): Promise<UploadResult> {
    this.clearTimers();

    if (this.inFlightFlush) {
      this.flushRequestedWhileBusy = true;
      return this.inFlightFlush;
    }

    const run = this.runSerialized(() => this.executeFlush());
    this.inFlightFlush = run;
    try {
      const result = await run;
      if (this.flushRequestedWhileBusy) {
        this.flushRequestedWhileBusy = false;
        if (result.uploaded && (await this.outbox.count()) > 0) {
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

  /**
   * Uploads a zero-part heartbeat batch (`parts: []`, optional `adopts`) under
   * the same single-flight lock and `highWaterSeq` as `executeFlush`.
   */
  async uploadHeartbeat(opts?: UploadHeartbeatOptions): Promise<void> {
    return this.runSerialized(() => this.executeHeartbeat(opts));
  }

  private async listHighestOwnSeq(): Promise<number> {
    const prefix = `${this.vaultId}/updates/${this.identity.deviceId}/`;
    const keys = await listAllKeys(this.objectStore, prefix);
    let highest = 0;

    for (const key of keys) {
      try {
        const seq = parseSeq(key);
        if (seq > highest) {
          highest = seq;
        }
      } catch {
        // Ignore non-sequence keys under prefix
      }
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
    return putCreateOnly(this.objectStore, this.localStore, key, body, {
      logger: this.logger,
      state: this.conditionalPutState,
    });
  }

  private resolveEncryption(): ResolvedEncryption {
    if (!this.getKeyRing) return { mode: 'plaintext', epoch: this.getCurrentEpoch?.() ?? 1 };
    const keyRing = this.getKeyRing();
    if (!keyRing) return { mode: 'paused' };
    if (keyRing.vaultId !== this.vaultId) throw new Error('KeyRing vaultId does not match uploader vaultId');
    const epoch = this.getCurrentEpoch
      ? this.getCurrentEpoch()
      : keyRing.secrets.reduce((max, s) => (s.epoch > max ? s.epoch : max), 0);
    const secret = keyRing.secrets.find((s) => s.epoch === epoch)?.secret;
    if (!secret) {
      this.logger.warn('Skipping upload: key ring lacks secret for current epoch', { epoch });
      return { mode: 'paused' };
    }
    return { mode: 'encrypted', epoch, key: dataKey(this.vaultId, epoch, secret) };
  }

  private encodeBatchEnvelope(
    seq: number,
    parts: BatchPart[],
    plaintext: Uint8Array,
    encryption: ActiveEncryption,
    extra?: { bridgeKs?: number[]; adopts?: Record<string, number> },
  ): Uint8Array {
    const heads = this.getMemberHeads?.();
    const header: EnvelopeHeader = {
      kind: 'batch', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION,
      pluginVersion: this.pluginVersion, loroVersion: this.loroVersion,
      encryption: 'data-key', epoch: encryption.epoch, vaultId: this.vaultId,
      deviceId: this.identity.deviceId, publicKey: this.identity.publicKey,
      seq, createdAt: this.clock.now(), parts,
      ...(heads && heads.length > 0 ? { memberHeads: [...heads] } : {}),
      ...(extra?.bridgeKs && extra.bridgeKs.length > 0 ? { bridgeKs: extra.bridgeKs } : {}),
      ...(extra?.adopts && Object.keys(extra.adopts).length > 0 ? { adopts: { ...extra.adopts } } : {}),
    };
    const payload = encryption.mode === 'encrypted'
      ? (raw: Uint8Array) => sealPayload(encryption.key, plaintext, raw, this.random)
      : plaintext;
    return encodeEnvelope(header, payload, (bytes) => this.identity.sign(bytes));
  }

  private splitByBridgeKLimit(entries: OutboxEntry[]): OutboxEntry[][] {
    const chunks: OutboxEntry[][] = [];
    let chunk: OutboxEntry[] = [];
    let seenKs = new Set<number>();
    for (const entry of entries) {
      const k = entry.bytes.length > 0 ? entry.bridgeK : undefined;
      if (k !== undefined && !seenKs.has(k) && seenKs.size >= MAX_BRIDGE_KS_PER_BATCH) {
        chunks.push(chunk);
        chunk = [entry];
        seenKs = new Set([k]);
      } else {
        chunk.push(entry);
        if (k !== undefined) seenKs.add(k);
      }
    }
    if (chunk.length > 0) chunks.push(chunk);
    return chunks;
  }

  private async uploadStagedBlobs(
    entries: OutboxEntry[],
    encryption: ActiveEncryption,
  ): Promise<number> {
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
      const wireBytes =
        encryption.mode === 'encrypted'
          ? sealBlob(encryption.key, encryption.epoch, bytes, key, this.random)
          : bytes;
      const res = await this.putCreateOnly(key, wireBytes);
      if (res === 'created') {
        uploadedCount += 1;
      }
    }
    return uploadedCount;
  }

  private packBatch(
    entries: OutboxEntry[],
    seq: number,
    encryption: ActiveEncryption,
  ): { wire: Uint8Array; parts: BatchPart[] } {
    const sorted = [...entries].sort((a, b) => {
      const docCmp = compareLex(a.docId, b.docId);
      if (docCmp !== 0) return docCmp;
      return compareLex(a.id, b.id);
    });

    const parts: BatchPart[] = [];
    const bridgeKSet = new Set<number>();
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
      if (entry.bridgeK !== undefined) {
        bridgeKSet.add(entry.bridgeK);
      }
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

    const bridgeKs =
      bridgeKSet.size > 0 ? Array.from(bridgeKSet).sort((a, b) => a - b) : undefined;
    const wire = this.encodeBatchEnvelope(seq, parts, payload, encryption, { bridgeKs });

    return { wire, parts };
  }

  private async uploadBatchWithRetry(buildWire: (seq: number) => Uint8Array): Promise<number> {
    let seq = this.highWaterSeq + 1;
    for (let attempt = 0; attempt < MAX_SEQ_RETRY_ATTEMPTS; attempt++) {
      const key = updateKey(this.vaultId, this.identity.deviceId, seq);
      if ((await this.putCreateOnly(key, buildWire(seq))) === 'created') {
        this.highWaterSeq = seq;
        await this.localStore.put('meta', META_LAST_SEQ_KEY, seq);
        return seq;
      }
      this.logger.warn('Batch key already exists; relisting own prefix to advance seq', { seq });
      this.highWaterSeq = Math.max(seq, await this.listHighestOwnSeq());
      seq = this.highWaterSeq + 1;
    }
    throw new ObjectStoreError('put', 412, `Exhausted ${MAX_SEQ_RETRY_ATTEMPTS} retries advancing upload sequence number`);
  }

  private async executeHeartbeat(opts?: UploadHeartbeatOptions): Promise<void> {
    if (this.isReadOnly() || !this.platform.isOnline()) return;
    try {
      const encryption = this.resolveEncryption();
      if (encryption.mode === 'paused') return;
      await this.ensureSeqInitialized();
      const uploadedSeq = await this.uploadBatchWithRetry((seq) =>
        this.encodeBatchEnvelope(seq, [], new Uint8Array(0), encryption, { adopts: opts?.adopts }),
      );
      this.logger.debug('Uploaded heartbeat batch', { seq: uploadedSeq });
    } catch (err) {
      await this.handleUploadError(err);
    }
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

    let anyUploaded = false;
    let lastUploadedSeq: number | undefined;
    let totalEntryCount = 0;
    let totalBlobCount = 0;

    try {
      const encryption = this.resolveEncryption();
      if (encryption.mode === 'paused') {
        await this.refreshPendingStatus();
        return { uploaded: false, entryCount: 0, blobCount: 0 };
      }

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

      for (const chunk of this.splitByBridgeKLimit(entries)) {
        const chunkBlobCount = await this.uploadStagedBlobs(chunk, encryption);
        totalBlobCount += chunkBlobCount;

        if (chunk.every((e) => e.bytes.length === 0)) {
          await this.outbox.remove(chunk.map((e) => e.id));
          totalEntryCount += chunk.length;
          anyUploaded = true;
          continue;
        }

        const uploadedSeq = await this.uploadBatchWithRetry(
          (seq) => this.packBatch(chunk, seq, encryption).wire,
        );
        await this.onBeforeOutboxRemove?.();
        await this.outbox.remove(chunk.map((e) => e.id));

        lastUploadedSeq = uploadedSeq;
        totalEntryCount += chunk.length;
        anyUploaded = true;
        this.logger.debug('Uploaded batch', {
          seq: uploadedSeq,
          entryCount: chunk.length,
          blobCount: chunkBlobCount,
        });
      }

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

      return {
        uploaded: anyUploaded,
        ...(lastUploadedSeq !== undefined ? { seq: lastUploadedSeq } : {}),
        entryCount: totalEntryCount,
        blobCount: totalBlobCount,
      };
    } catch (err) {
      await this.handleUploadError(err);
      return {
        uploaded: anyUploaded,
        ...(lastUploadedSeq !== undefined ? { seq: lastUploadedSeq } : {}),
        entryCount: totalEntryCount,
        blobCount: totalBlobCount,
      };
    }
  }

  private async handleUploadError(err: unknown): Promise<void> {
    const isAuthDenied = err instanceof ObjectStoreError && err.status === 403;
    if (isAuthDenied) this.onSyncHalted?.('auth-denied');
    const status = err instanceof ObjectStoreError ? err.status : undefined;
    const op = err instanceof ObjectStoreError ? err.op : 'put';
    const message = err instanceof Error ? err.message : String(err);
    const errorText = `Upload failed${status !== undefined ? ` (HTTP ${status})` : ''}: ${message}`;
    this.logger.error('Upload failed', { op, status, error: message });
    const [pending, oldestPendingAt] = await Promise.all([this.outbox.count(), this.outbox.oldestAt()]);
    this.status.update({ pending, oldestPendingAt, lastError: errorText });
    if (!isAuthDenied || !this.onSyncHalted) {
      this.emitRateLimitedError(`upload:${status ?? op}`, errorText);
    }
  }
}
