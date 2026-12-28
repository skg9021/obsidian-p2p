import { NoteStore } from '../model/note-store';
import { VaultModel } from '../model/vault-model';
import {
  Clock,
  LocalStore,
  Logger,
  ObjectStore,
  ObjectStoreError,
  PlatformEnv,
} from '../ports';
import { BackupStatusObservable } from './diagnostics';
import { VAULT_DOC_ID, decodeEnvelope, parseSeq } from './envelope';
import { BatchVerifier } from './verifier';

export const DEFAULT_POLL_INTERVAL_SECONDS = 60;
export const DEVICE_DISCOVERY_INTERVAL_MS = 15 * 60 * 1000;
export const DOC_BATCHES_META_KEY = 'docBatches';
export const POLLER_DEVICES_META_KEY = 'poller:devices';

const NOTICE_RATE_LIMIT_MS = 60_000;

export interface DocBatchRef {
  deviceId: string;
  seq: number;
}

export type DocBatchesIndex = Record<string, DocBatchRef[]>;

export interface RemoteChangedEvent {
  vaultChanged: boolean;
  docIds: string[];
}

export interface PollerNotice {
  kind: 'poll-error';
  message: string;
}

export interface PollResult {
  batchesImported: number;
  vaultChanged: boolean;
  changedDocIds: string[];
  discoveredDevices: string[];
  hadError: boolean;
}

export interface PollerOptions {
  vaultId: string;
  deviceId: string;
  vault: VaultModel;
  noteStore: NoteStore;
  objectStore: ObjectStore;
  localStore: LocalStore;
  platform: PlatformEnv;
  clock: Clock;
  logger: Logger;
  status: BackupStatusObservable;
  verifier: BatchVerifier;
  isFetched: (docId: string) => boolean | Promise<boolean>;
  pollIntervalSeconds?: number;
  discoveryIntervalMs?: number;
  onRemoteChanged?: (event: RemoteChangedEvent) => Promise<void> | void;
  onNotice?: (notice: PollerNotice) => void;
}

export function pollerCursorMetaKey(remoteDeviceId: string): string {
  return `poller:cursor:${remoteDeviceId}`;
}

export function pollerIndexedFromMetaKey(remoteDeviceId: string): string {
  return `poller:indexedFrom:${remoteDeviceId}`;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function extractDeviceIdFromPrefix(updatesPrefix: string, fullPrefix: string): string | null {
  if (!fullPrefix.startsWith(updatesPrefix)) {
    return null;
  }
  const rest = fullPrefix.slice(updatesPrefix.length).replace(/\/+$/, '');
  if (rest.length === 0 || rest.includes('/')) {
    return null;
  }
  return rest;
}

/**
 * Durable bucket poller (G2, D7 / §8).
 *
 * - Polls every `pollIntervalSeconds` (default 60 s) while in foreground, plus
 *   `pollNow()` on launch/resume.
 * - Discovers device prefixes (`delimiter: '/'`) on launch, resume, `pollNow()`,
 *   and every 15 minutes; skips own `deviceId` prefix.
 * - Uses per-device `startAfter` cursors persisted in `LocalStore('meta')`.
 * - Verifies every batch, updates `LocalStore('meta', 'docBatches')` inverted
 *   index, imports vault-doc parts and fetched note parts (via `importBatch`),
 *   and drops unfetched payloads without keeping a RAM cache.
 */
export class Poller {
  private readonly vaultId: string;
  private readonly deviceId: string;
  private readonly vault: VaultModel;
  private readonly noteStore: NoteStore;
  private readonly objectStore: ObjectStore;
  private readonly localStore: LocalStore;
  private readonly platform: PlatformEnv;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly status: BackupStatusObservable;
  private readonly verifier: BatchVerifier;
  private readonly isFetched: (docId: string) => boolean | Promise<boolean>;
  private readonly pollIntervalMs: number;
  private readonly discoveryIntervalMs: number;
  private readonly onRemoteChanged?: (event: RemoteChangedEvent) => Promise<void> | void;
  private readonly onNotice?: (notice: PollerNotice) => void;

  private running = false;
  private pollTimer: unknown = null;
  private lastDiscoveryAt: number | null = null;
  private knownDevices = new Set<string>();
  private devicesLoadedFromMeta = false;
  private inFlightPoll: Promise<PollResult> | null = null;
  private readonly lastNoticeAtByKey = new Map<string, number>();

  constructor(opts: PollerOptions) {
    this.vaultId = opts.vaultId;
    this.deviceId = opts.deviceId;
    this.vault = opts.vault;
    this.noteStore = opts.noteStore;
    this.objectStore = opts.objectStore;
    this.localStore = opts.localStore;
    this.platform = opts.platform;
    this.clock = opts.clock;
    this.logger = opts.logger;
    this.status = opts.status;
    this.verifier = opts.verifier;
    this.isFetched = opts.isFetched;
    this.pollIntervalMs = Math.max(
      1000,
      Math.floor((opts.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1000),
    );
    this.discoveryIntervalMs = opts.discoveryIntervalMs ?? DEVICE_DISCOVERY_INTERVAL_MS;
    this.onRemoteChanged = opts.onRemoteChanged;
    this.onNotice = opts.onNotice;
  }

  private clearTimer(): void {
    if (this.pollTimer !== null) {
      this.clock.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleNextPoll(): void {
    if (!this.running) {
      return;
    }
    this.clearTimer();
    this.pollTimer = this.clock.setTimeout(() => {
      this.pollTimer = null;
      if (!this.running) {
        return;
      }
      void this.pollTick(false).finally(() => {
        this.scheduleNextPoll();
      });
    }, this.pollIntervalMs);
  }

  private emitRateLimitedError(rateKey: string, message: string): void {
    const now = this.clock.now();
    const prev = this.lastNoticeAtByKey.get(rateKey);
    if (prev !== undefined && now - prev < NOTICE_RATE_LIMIT_MS) {
      return;
    }
    this.lastNoticeAtByKey.set(rateKey, now);
    this.onNotice?.({ kind: 'poll-error', message });
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.scheduleNextPoll();
  }

  stop(): void {
    this.running = false;
    this.clearTimer();
  }

  onAppBackground(): void {
    this.stop();
  }

  async onAppForeground(): Promise<PollResult> {
    this.start();
    return this.pollNow();
  }

  /**
   * Immediately runs device-prefix discovery and polls all remote devices.
   */
  async pollNow(): Promise<PollResult> {
    return this.pollTick(true);
  }

  /**
   * Executes one poll tick. Runs device discovery only when `forceDiscovery`
   * is true, on the first poll, or after `discoveryIntervalMs` (15 min).
   */
  async pollTick(forceDiscovery = false): Promise<PollResult> {
    if (this.inFlightPoll) {
      return this.inFlightPoll;
    }

    const run = this.executePoll(forceDiscovery);
    this.inFlightPoll = run;
    try {
      return await run;
    } finally {
      if (this.inFlightPoll === run) {
        this.inFlightPoll = null;
      }
    }
  }

  private async ensureDevicesLoaded(): Promise<void> {
    if (this.devicesLoadedFromMeta) {
      return;
    }
    this.devicesLoadedFromMeta = true;
    const saved = await this.localStore.get<string[]>('meta', POLLER_DEVICES_META_KEY);
    if (Array.isArray(saved)) {
      for (const id of saved) {
        if (typeof id === 'string' && id.length > 0 && id !== this.deviceId) {
          this.knownDevices.add(id);
        }
      }
    }
  }

  private async discoverDevices(): Promise<void> {
    const updatesPrefix = `${this.vaultId}/updates/`;
    let startAfter: string | undefined;

    for (;;) {
      const page = await this.objectStore.list(updatesPrefix, {
        delimiter: '/',
        startAfter,
      });

      let lastItem: string | undefined;
      for (const prefix of page.prefixes) {
        if (!lastItem || prefix > lastItem) {
          lastItem = prefix;
        }
        const remoteId = extractDeviceIdFromPrefix(updatesPrefix, prefix);
        if (remoteId && remoteId !== this.deviceId) {
          this.knownDevices.add(remoteId);
        }
      }
      for (const key of page.keys) {
        if (!lastItem || key > lastItem) {
          lastItem = key;
        }
      }

      if (!page.truncated || !lastItem || lastItem === startAfter) {
        break;
      }
      startAfter = lastItem;
    }

    this.lastDiscoveryAt = this.clock.now();
    await this.localStore.put(
      'meta',
      POLLER_DEVICES_META_KEY,
      Array.from(this.knownDevices).sort(compareLex),
    );
  }

  private async listDeviceKeys(
    remoteDeviceId: string,
    cursor: string | undefined,
  ): Promise<string[]> {
    const prefix = `${this.vaultId}/updates/${remoteDeviceId}/`;
    const keySet = new Set<string>();
    let startAfter = cursor;

    for (;;) {
      const page = await this.objectStore.list(prefix, { startAfter });
      let maxKeyInPage: string | undefined;
      for (const key of page.keys) {
        if (cursor !== undefined && key <= cursor) {
          continue;
        }
        keySet.add(key);
        if (!maxKeyInPage || key > maxKeyInPage) {
          maxKeyInPage = key;
        }
      }
      if (!page.truncated || !maxKeyInPage || maxKeyInPage === startAfter) {
        break;
      }
      startAfter = maxKeyInPage;
    }

    return Array.from(keySet).sort(compareLex);
  }

  private async recordDocBatches(
    docIds: Iterable<string>,
    remoteDeviceId: string,
    seq: number,
  ): Promise<void> {
    const existing =
      (await this.localStore.get<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY)) ?? {};
    let dirty = false;

    for (const docId of docIds) {
      const list = existing[docId] ? [...existing[docId]] : [];
      const alreadyPresent = list.some(
        (ref) => ref.deviceId === remoteDeviceId && ref.seq === seq,
      );
      if (!alreadyPresent) {
        list.push({ deviceId: remoteDeviceId, seq });
        existing[docId] = list;
        dirty = true;
      }
    }

    if (dirty) {
      await this.localStore.put('meta', DOC_BATCHES_META_KEY, existing);
    }
  }

  private async executePoll(forceDiscovery: boolean): Promise<PollResult> {
    const emptyResult: PollResult = {
      batchesImported: 0,
      vaultChanged: false,
      changedDocIds: [],
      discoveredDevices: Array.from(this.knownDevices).sort(compareLex),
      hadError: false,
    };

    if (this.verifier.isReadOnly() || !this.platform.isOnline()) {
      return emptyResult;
    }

    await this.ensureDevicesLoaded();

    let batchesImported = 0;
    let vaultChanged = false;
    const changedDocIds = new Set<string>();
    let hadError = false;

    try {
      const now = this.clock.now();
      const shouldDiscover =
        forceDiscovery ||
        this.lastDiscoveryAt === null ||
        now - this.lastDiscoveryAt >= this.discoveryIntervalMs;

      if (shouldDiscover) {
        await this.discoverDevices();
      }

      const devices = Array.from(this.knownDevices).sort(compareLex);

      for (const remoteDeviceId of devices) {
        if (this.verifier.isReadOnly()) {
          break;
        }
        if (remoteDeviceId === this.deviceId) {
          continue;
        }

        const cursorKey = pollerCursorMetaKey(remoteDeviceId);
        const cursor = await this.localStore.get<string>('meta', cursorKey);
        if (cursor === undefined) {
          const indexedFromKey = pollerIndexedFromMetaKey(remoteDeviceId);
          const existingFloor = await this.localStore.get<number>('meta', indexedFromKey);
          if (existingFloor === undefined) {
            await this.localStore.put('meta', indexedFromKey, 0);
          }
        }
        const keys = await this.listDeviceKeys(remoteDeviceId, cursor);

        for (const key of keys) {
          if (this.verifier.isReadOnly()) {
            break;
          }

          const wire = await this.objectStore.get(key);
          if (wire === null) {
            // Eventual consistency lag: stop advancing cursor for this device and retry later
            break;
          }

          let decoded;
          try {
            decoded = decodeEnvelope(wire);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.verifier.reportInvalidBatch(key, `envelope decode failed: ${msg}`);
            await this.localStore.put('meta', cursorKey, key);
            continue;
          }

          const verifyResult = this.verifier.verify(decoded, key, {
            expectedVaultId: this.vaultId,
            expectedDeviceId: remoteDeviceId,
          });

          if (verifyResult === 'unsupported') {
            // Entered read-only mode; do not advance cursor or import
            break;
          }

          if (verifyResult !== 'ok') {
            // Invalid batch skipped; advance cursor past corrupt object
            await this.localStore.put('meta', cursorKey, key);
            continue;
          }

          let seq: number;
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
          const partsByDoc = new Map<string, Uint8Array[]>();
          for (const part of parts) {
            const slice = decoded.payload.subarray(part.offset, part.offset + part.length);
            const list = partsByDoc.get(part.docId);
            if (list) {
              list.push(slice);
            } else {
              partsByDoc.set(part.docId, [slice]);
            }
          }

          if (partsByDoc.size > 0) {
            await this.recordDocBatches(partsByDoc.keys(), remoteDeviceId, seq);
          }

          // Import vault doc parts first so registry/tree are up to date
          const vaultSlices = partsByDoc.get(VAULT_DOC_ID);
          if (vaultSlices && vaultSlices.length > 0) {
            this.vault.importBatch(vaultSlices);
            vaultChanged = true;
          }

          // Import parts for fetched notes; drop unfetched payloads (D7)
          for (const [docId, slices] of partsByDoc.entries()) {
            if (docId === VAULT_DOC_ID || slices.length === 0) {
              continue;
            }
            const fetched = await this.isFetched(docId);
            if (!fetched) {
              continue;
            }
            await this.noteStore.importBatch(docId, slices);
            changedDocIds.add(docId);
          }

          batchesImported += 1;
          await this.localStore.put('meta', cursorKey, key);
        }
      }

      this.status.update({
        lastPollAt: this.clock.now(),
        lastError: null,
      });

      if (vaultChanged || changedDocIds.size > 0) {
        await this.onRemoteChanged?.({
          vaultChanged,
          docIds: Array.from(changedDocIds),
        });
      }
    } catch (err) {
      hadError = true;
      const statusSuffix =
        err instanceof ObjectStoreError && err.status !== undefined
          ? ` (HTTP ${err.status})`
          : '';
      const message = err instanceof Error ? err.message : String(err);
      const errorText = `Poll failed${statusSuffix}: ${message}`;

      this.logger.error('Poll failed', {
        op: err instanceof ObjectStoreError ? err.op : 'list',
        status: err instanceof ObjectStoreError ? err.status : undefined,
        error: message,
      });

      this.status.update({ lastError: errorText });
      this.emitRateLimitedError(
        `poll:${err instanceof ObjectStoreError ? err.status ?? err.op : 'error'}`,
        errorText,
      );
    }

    return {
      batchesImported,
      vaultChanged,
      changedDocIds: Array.from(changedDocIds),
      discoveredDevices: Array.from(this.knownDevices).sort(compareLex),
      hadError,
    };
  }
}
