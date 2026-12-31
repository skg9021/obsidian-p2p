import { OpId } from 'loro-crdt';
import { BaseRecord, DiskBridge, DiskEvent } from './bridge/disk-bridge';
import { VaultFilter } from './bridge/vault-filter';
import { createAuthorResolver } from './history/author-resolver';
import type { DevicePlatform } from './history/device-names';
import type { HistoryAuthor } from './history/history-types';
import type { KeyRing } from './members/crypto';
import { META_GENESIS_HASH_KEY, type MemberState } from './members/log';
import { type BucketAddress, type MemberRefreshResult, type MemberService, createMemberService } from './members/service';
import { NoteStore } from './model/note-store';
import { ComputedView, computeView } from './model/tree-view';
import { VaultModel } from './model/vault-model';
import {
  BucketMetadata,
  Clock,
  DiskPort,
  EditorPort,
  LocalStore,
  Logger,
  ObjectStore,
  ObjectStoreError,
  PlatformEnv,
  Random,
  SecureStore,
} from './ports';
import { DeviceIdentity, loadOrCreate } from './sync/device-identity';
import { BackupStatus, BackupStatusObservable, LogBuffer, type SyncHaltedReason, type SyncWarning } from './sync/diagnostics';
import {
  FORMAT_VERSION,
  VAULT_DOC_ID,
  base32Encode,
  decodeEnvelope,
  updateKey,
  vaultJsonKey,
} from './sync/envelope';
import { Outbox } from './sync/outbox';
import {
  DEFAULT_POLL_INTERVAL_SECONDS,
  DOC_BATCHES_META_KEY,
  type DocBatchesIndex,
  META_ADOPTED_CUTOFFS_KEY,
  PollResult,
  Poller,
  RemoteChangedEvent,
} from './sync/poller';
import { META_CONDITIONAL_PUT_KEY, putCreateOnly } from './sync/store-utils';
import { UploadResult, Uploader } from './sync/uploader';
import { CompactionResult, Compactor, type MergedManifestMap, catchUpVault, createKeyRingReadSession, emitIgnoredManifestWarning, loadMergedManifest, loadVerifiedSnapshot, verifyAndOpenBatch } from './sync/compactor';
import {
  ContentFetcher,
  DownloadQueueState,
  FreeUpSpaceResult,
  checkDivergence,
} from './sync/content-fetcher';
import { BatchVerifier } from './sync/verifier';
import {
  DEFAULT_GC_GRACE_DAYS, DEFAULT_GC_INTERVAL_DAYS, DEFAULT_STORAGE_QUOTA_GB, META_LAST_GC_LOG_KEY,
  OwnerGarbageCollector, type VerifiedGcLogEntry, computeGlobalCovered, readLatestOwnerGcLog,
} from './sync/gc';
import { Quarantine, type QuarantineEntry } from './sync/quarantine';

const VAULT_SNAPSHOT_META_KEY = 'vault:snapshot';
const DEFAULT_PLUGIN_VERSION = '0.2.0';
const DEFAULT_LORO_VERSION = '1.21.1';
const PENDING_JOIN_POLL_INTERVAL_MS = 60_000;
const HALTED_MSG: Record<SyncHaltedReason, string> = {
  removed: 'You were removed from this vault',
  'auth-denied': 'Bucket access denied. You may have been removed, or the bucket key was replaced. Ask an active member for a re-link code',
};
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface ReadableObservable<T> {
  get(): T;
  subscribe(listener: (value: T) => void): () => void;
}

export interface EventObservable<T> {
  subscribe(listener: (value: T) => void): () => void;
}

export interface SyncNotice {
  kind:
    | 'restored'
    | 'merged-create'
    | 'placeholder-edit'
    | 'read-only'
    | 'removed'
    | 'auth-denied'
    | 'invalid-batch'
    | 'upload-error'
    | 'poll-error'
    | 'offline-fetch'
    | 'fetch-error'
    | 'info';
  message: string;
  path?: string;
  docId?: string;
}

export type { CompactionResult, DownloadQueueState, FreeUpSpaceResult };

export interface VaultJson {
  formatVersion: number;
  vaultId: string;
  createdAt: number;
}

export interface CreateVaultResult {
  vaultId: string;
  createdAt: number;
  alreadyExisted: boolean;
}

export const MIN_HIDDEN_VERSION_DAYS = 30;

export interface BucketCheckResult {
  ok: boolean;
  list: 'pass' | 'fail';
  get: 'pass' | 'fail' | 'skipped';
  vaultJson: 'found' | 'missing' | 'invalid' | 'skipped';
  conditionalPut: 'supported' | 'fallback' | 'unknown';
  metadata: BucketMetadata;
  warnings: string[];
  errors: string[];
}

export function computeBucketWarnings(metadata: BucketMetadata): string[] {
  const warnings: string[] = [];
  if (metadata.versioning !== 'enabled') {
    warnings.push(
      `Bucket versioning is ${metadata.versioning}: overwritten or hidden files cannot be restored.`,
    );
  }
  if (metadata.hiddenVersionDays === null) {
    warnings.push(
      'No enabled lifecycle rule for hidden versions: deleted files will never free space.',
    );
  } else if (metadata.hiddenVersionDays < MIN_HIDDEN_VERSION_DAYS) {
    warnings.push(
      `Lifecycle rule purges hidden versions after ${metadata.hiddenVersionDays} day(s) (minimum recommended: ${MIN_HIDDEN_VERSION_DAYS} days).`,
    );
  }
  return warnings;
}

export interface SyncCorePorts {
  objectStore: ObjectStore;
  localStore: LocalStore;
  disk: DiskPort;
  secureStore: SecureStore;
  platform: PlatformEnv;
  editor: EditorPort;
  clock: Clock;
  random: Random;
  logger: Logger;
}

export interface SyncCoreSettings {
  pollIntervalSeconds?: number;
  maxLruNoteDocs?: number;
  keepFullCopy?: boolean;
  pluginVersion?: string;
  loroVersion?: string;
  idleUploadDelayMs?: number;
  maxUploadDelayMs?: number;
  discoveryIntervalMs?: number;
  deviceName?: string;
  devicePlatform?: DevicePlatform;
  /**
   * M2 default: when true (before M3 ContentFetcher is wired in), newly seen
   * remote notes are automatically marked fetched when their parts arrive in
   * polled batches. M3 Slice 11 sets this to false and uses ContentFetcher.
   */
  autoFetchOnPoll?: boolean;
  gcGraceDays?: number;
  gcIntervalDays?: number;
  storageQuotaGb?: number;
}

export interface HistoryProvider {
  getHistory(docId: string): Promise<unknown[]>;
  revert(docId: string, frontier: OpId[]): Promise<void>;
}

export interface CreateSyncCoreOptions {
  ports: SyncCorePorts;
  vaultId: string;
  settings?: SyncCoreSettings;
  filter?: VaultFilter;
  logBuffer?: LogBuffer;
  historyProvider?: HistoryProvider;
  bucketAddress?: BucketAddress;
  gcGraceDays?: number;
  gcIntervalDays?: number;
  storageQuotaGb?: number;
}

export interface SyncCore {
  readonly deviceId: string;
  readonly peerId: string;
  readonly vaultId: string;
  readonly vault: VaultModel;
  readonly noteStore: NoteStore;
  readonly outbox: Outbox;
  readonly diskBridge: DiskBridge;
  readonly logBuffer: LogBuffer;
  readonly compactor: Compactor;
  readonly contentFetcher: ContentFetcher;
  readonly members: MemberService;

  readonly status$: ReadableObservable<BackupStatus>;
  readonly notices$: EventObservable<SyncNotice>;
  readonly remoteChanged$: EventObservable<RemoteChangedEvent>;
  readonly queue$: ReadableObservable<DownloadQueueState>;
  readonly quarantine$: ReadableObservable<QuarantineEntry[]>;
  readonly warnings$: ReadableObservable<SyncWarning[]>;

  start(): Promise<void>;
  stop(): Promise<void>;
  createVault(explicitVaultId?: string): Promise<CreateVaultResult>;
  setDeviceProfile(name: string, platform: DevicePlatform): boolean;
  onAppBackground(): Promise<void>;
  onAppForeground(): Promise<void>;

  flushNow(): Promise<UploadResult>;
  pollNow(): Promise<PollResult>;
  compactNow(): Promise<CompactionResult>;
  retryQuarantine(): Promise<void>;
  resolveAuthor(peer: bigint): HistoryAuthor;
  onDiskChange(path: string): Promise<void>;
  onDiskBatch(events: DiskEvent[]): Promise<void>;
  getView(): ComputedView;

  // On-demand content fetcher, Keep full copy, and Free up space (M3)
  fetch(path: string): Promise<void>;
  freeUpSpace(paths: string[]): Promise<FreeUpSpaceResult>;
  setKeepFullCopy(enabled: boolean): void;

  checkBucket(): Promise<BucketCheckResult>;
  exportDiagnostics(redact?: boolean): Promise<string>;

  // Optional history/revert hooks for Slice 8/9
  history(path: string): Promise<unknown[]>;
  revert(path: string, frontier: OpId[]): Promise<void>;
}

/**
 * Generates a 128-bit RFC 4648 lowercase unpadded Base32 vault ID (26 chars).
 */
export function generateVaultId(random: Random): string {
  return base32Encode(random.bytes(16));
}

class SimpleEventEmitter<T> implements EventObservable<T> {
  private readonly listeners = new Set<(value: T) => void>();

  emit(value: T): void {
    for (const listener of this.listeners) {
      listener(value);
    }
  }

  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

class SimpleReadableStore<T> implements ReadableObservable<T> {
  private value: T;
  private readonly listeners = new Set<(value: T) => void>();

  constructor(initial: T) {
    this.value = initial;
  }

  get(): T {
    return this.value;
  }

  set(next: T): void {
    this.value = next;
    for (const listener of this.listeners) {
      listener(this.value);
    }
  }

  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    listener(this.value);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Core composition root (Item 30).
 *
 * Wires `DeviceIdentity`, `VaultModel`, `NoteStore`, `DiskBridge`, `Outbox`,
 * `Uploader`, `BatchVerifier`, `Poller`, and `LogBuffer` with zero Obsidian or
 * Svelte dependencies.
 */
export function createSyncCore(options: CreateSyncCoreOptions): SyncCore {
  const { ports, settings = {} } = options;
  const pluginVersion = settings.pluginVersion ?? DEFAULT_PLUGIN_VERSION;
  const loroVersion = settings.loroVersion ?? DEFAULT_LORO_VERSION;
  const autoFetchOnPoll = settings.autoFetchOnPoll ?? (settings.keepFullCopy ?? true);
  const gcGraceDays = options.gcGraceDays ?? settings.gcGraceDays ?? DEFAULT_GC_GRACE_DAYS;
  const gcIntervalDays = options.gcIntervalDays ?? settings.gcIntervalDays ?? DEFAULT_GC_INTERVAL_DAYS;
  const storageQuotaGb = options.storageQuotaGb ?? settings.storageQuotaGb ?? DEFAULT_STORAGE_QUOTA_GB;

  let currentVaultId = options.vaultId;
  let keepFullCopy = settings.keepFullCopy ?? false;
  let currentDeviceName = settings.deviceName?.trim() ?? '';
  let currentDevicePlatform: DevicePlatform | undefined = settings.devicePlatform;
  let started = false, isForeground = true, halted = false, pendingJoinActive = false, memberLogLoaded = false, inExplicitPoll = false;
  let haltedReason: SyncHaltedReason | null = null, pendingJoinTimer: unknown = null, pendingJoinInFlight: Promise<void> | null = null;
  let cachedOwnerView: MergedManifestMap | null = null, lastGcLog: VerifiedGcLogEntry | null = null, lastHandledPollAt: number | null = null;
  let cachedAdoptedCutoffs: Record<string, number> = {};
  let currentView: ComputedView | undefined;
  let unsubVaultUpdates: (() => void) | null = null, unsubMembers: (() => void) | null = null;

  const fetchedDocs = new Set<string>();
  const warningsMap = new Map<string, SyncWarning>();
  const statusObservable = new BackupStatusObservable();
  const noticesEmitter = new SimpleEventEmitter<SyncNotice>();
  const remoteChangedEmitter = new SimpleEventEmitter<RemoteChangedEvent>();
  const warningsStore = new SimpleReadableStore<SyncWarning[]>([]);
  const queueStore = new SimpleReadableStore<DownloadQueueState>({
    active: 0,
    total: 0,
    completed: 0,
    running: false,
  });

  const logBuffer =
    options.logBuffer ??
    new LogBuffer({
      clock: ports.clock,
    });

  // Identity loaded from the vault-scoped SecureStore
  let identity: DeviceIdentity = loadOrCreate(ports.secureStore, ports.random);

  const outbox = new Outbox(ports.localStore, ports.clock);
  const quarantine = new Quarantine(ports.localStore);
  let vault = new VaultModel(identity.mainPeer);

  const verifier = new BatchVerifier({
    logger: ports.logger,
    clock: ports.clock,
    status: statusObservable,
    onNotice: (n) => noticesEmitter.emit({ kind: n.kind, message: n.message }),
  });

  const isAuthDenied = (err: unknown): boolean => err instanceof ObjectStoreError && err.status === 403;
  const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  const isSelfRemoved = (st: MemberState | null): boolean =>
    Boolean(st && Object.prototype.hasOwnProperty.call(st.removed, identity.deviceId));
  const emitWarnings = (): void => warningsStore.set(Array.from(warningsMap.values(), (w) => ({ ...w })));
  const addWarning = (w: SyncWarning): void => {
    const p = warningsMap.get(w.id);
    if (p && p.kind === w.kind && p.message === w.message && p.helpPath === w.helpPath && p.key === w.key) return;
    warningsMap.set(w.id, { ...w }); emitWarnings();
  };
  const clearWarning = (id: string): void => { if (warningsMap.delete(id)) emitWarnings(); };
  const clearPendingJoinTimer = (): void => { if (pendingJoinTimer !== null) { ports.clock.clearTimeout(pendingJoinTimer); pendingJoinTimer = null; } };
  const applyGcLog = (entry: VerifiedGcLogEntry | null): void => {
    lastGcLog = entry;
    if (!entry) return;
    statusObservable.update({ storage: { bytes: entry.payload.usage.bytes, quotaBytes: Math.max(0, storageQuotaGb) * 1e9, at: entry.at, ...(entry.payload.usageTruncated ? { truncated: true } : {}) } });
  };
  const handleSyncHalted = (reason: SyncHaltedReason): void => {
    const first = haltedReason !== reason;
    halted = true; haltedReason = reason; pendingJoinActive = false; clearPendingJoinTimer();
    poller.stop(); uploader.stop(); compactor.stop(); gc.stop();
    statusObservable.update({ syncHaltedReason: reason });
    if (first) { ports.logger.warn('Sync halted', { reason }); noticesEmitter.emit({ kind: reason, message: HALTED_MSG[reason] }); }
  };
  const handleMemberRefresh = (res: MemberRefreshResult): void => {
    for (const inv of res.invalid) if (inv.reason !== 'no-key') addWarning({ id: `invalid-member-log:${inv.hash || inv.reason}`, kind: 'invalid-member-log', message: `Ignored invalid member-log entry (${inv.reason})`, detectedAt: ports.clock.now() });
    if (isSelfRemoved(res.state)) handleSyncHalted('removed');
  };
  const getCurrentEpoch = (): number => {
    const ep = members.state()?.epoch.n;
    if (ep && ep > 0) return ep;
    const ring = members.getKeyRing();
    return ring ? ring.secrets.reduce((m, s) => (s.epoch > m ? s.epoch : m), 1) : 1;
  };
  const applyOwnerView = (ownerView: MergedManifestMap, lastOwnerSnapshotAt: number | null): void => {
    if (verifier.isReadOnly()) return;
    cachedOwnerView = ownerView; statusObservable.update({ lastOwnerSnapshotAt });
  };
  const r2SyncDeps = () => (r2Mode ? {
    getKeyRing: () => members.getKeyRing(), getCurrentEpoch, getMemberState: () => members.state(),
    getAdoptedCutoffs: () => ({ ...cachedAdoptedCutoffs }), refreshKeyRing,
    onWarning: addWarning, onOwnerViewUpdated: applyOwnerView,
  } : {});

  async function refreshAdoptedCutoffs(): Promise<Record<string, number>> {
    const raw = await ports.localStore.get<Record<string, number>>('meta', META_ADOPTED_CUTOFFS_KEY), next: Record<string, number> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) if (k && k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) next[k] = v;
    }
    return (cachedAdoptedCutoffs = next);
  }
  async function refreshKeyRing(): Promise<KeyRing | null> {
    if (halted || !ports.platform.isOnline()) return members.getKeyRing();
    try { handleMemberRefresh(await members.refreshMemberLog()); return members.getKeyRing(); }
    catch (err) {
      if (isAuthDenied(err)) { handleSyncHalted('auth-denied'); return null; }
      ports.logger.warn('Failed to refresh key ring via member log', { error: errMsg(err) });
      return members.getKeyRing();
    }
  }
  async function refreshOwnerView(): Promise<MergedManifestMap | null> {
    const state = members.state();
    if (!r2Mode || halted || verifier.isReadOnly() || !state || !currentVaultId || !ports.platform.isOnline()) return cachedOwnerView;
    try {
      const merged = await loadMergedManifest({ vaultId: currentVaultId, objectStore: ports.objectStore, verifier, logger: ports.logger, getKeyRing: () => members.getKeyRing(), refreshKeyRing, allowedSigners: state.owners, onIgnoredManifest: (d) => emitIgnoredManifestWarning(d, members.state() ?? state, addWarning, ports.clock.now()) });
      applyOwnerView(merged, merged.lastOwnerSnapshotAt);
    } catch (err) {
      if (isAuthDenied(err)) handleSyncHalted('auth-denied');
      else ports.logger.warn('Failed to refresh owner view', { error: errMsg(err) });
    }
    return cachedOwnerView;
  }
  async function refreshLatestGcLog(): Promise<void> {
    const state = members.state(), ring = members.getKeyRing();
    if (!r2Mode || halted || !state || !ring || !currentVaultId || !ports.platform.isOnline()) return;
    try {
      const latest = await readLatestOwnerGcLog({ vaultId: currentVaultId, objectStore: ports.objectStore, localStore: ports.localStore, memberState: state, keyRing: ring });
      if (latest) applyGcLog(latest);
    } catch (err) {
      if (isAuthDenied(err)) handleSyncHalted('auth-denied');
      else ports.logger.warn('Failed to read latest gc-log', { error: errMsg(err) });
    }
  }
  async function runCatchUpVault(): Promise<MergedManifestMap | null> {
    if (!currentVaultId || !ports.platform.isOnline() || halted) return null;
    if (r2Mode) await refreshAdoptedCutoffs();
    const res = await catchUpVault({
      vaultId: currentVaultId, myDeviceId: identity.deviceId, vault, objectStore: ports.objectStore,
      localStore: ports.localStore, verifier, logger: ports.logger, clock: ports.clock, ...r2SyncDeps(),
    });
    return res.mergedManifest;
  }
  async function catchUpFetchedNotes(merged: MergedManifestMap): Promise<void> {
    const state = members.state(), allowedSigners = state?.owners, globalCovered = computeGlobalCovered(merged);
    const ringSession = r2Mode ? createKeyRingReadSession(() => members.getKeyRing(), refreshKeyRing) : null;
    const docBatches = (await ports.localStore.get<DocBatchesIndex>('meta', DOC_BATCHES_META_KEY)) ?? {};
    let importedAny = false;
    for (const docId of Array.from(fetchedDocs)) {
      if (halted || verifier.isReadOnly()) break;
      if (docId === VAULT_DOC_ID || vault.getRegistryEntry(docId)?.kind === 'binary') continue;
      const docManifest = merged.get(docId), batches: Uint8Array[] = [], seen = new Set<string>();
      let snapFailed = false;
      for (const entry of docManifest?.entries ?? []) {
        const snap = await loadVerifiedSnapshot({ vaultId: currentVaultId, docId, expectedHash: entry.snapshot, objectStore: ports.objectStore, verifier, logger: ports.logger, ringSession, allowedSigners });
        if (snap === 'unsupported') return;
        if (snap === null) { snapFailed = true; break; }
        batches.push(snap);
      }
      if (snapFailed) continue;
      for (const ref of docBatches[docId] ?? []) {
        if (halted || verifier.isReadOnly()) break;
        const floor = Math.max(docManifest?.covered[ref.deviceId] ?? 0, globalCovered[ref.deviceId] ?? 0), rk = `${ref.deviceId}:${ref.seq}`;
        if (ref.deviceId === identity.deviceId || ref.seq <= floor || seen.has(rk)) continue;
        seen.add(rk);
        const key = updateKey(currentVaultId, ref.deviceId, ref.seq), wire = await ports.objectStore.get(key);
        if (!wire) continue;
        let decoded; try { decoded = decodeEnvelope(wire); } catch { continue; }
        const vRes = await verifyAndOpenBatch({ decoded, key, vaultId: currentVaultId, deviceId: ref.deviceId, verifier, logger: ports.logger, memberState: state, adoptedCutoffs: cachedAdoptedCutoffs, ringSession });
        if (vRes === 'unsupported') return;
        if (vRes.status !== 'ok') continue;
        for (const p of decoded.header.parts ?? []) if (p.docId === docId && p.length > 0) batches.push(vRes.plaintext.subarray(p.offset, p.offset + p.length));
      }
      if (batches.length > 0) {
        await noteStore.importBatch(docId, batches); importedAny = true;
        checkDivergence({ docId, doc: await noteStore.get(docId), ownerView: merged, vault, logger: ports.logger, onWarning: addWarning, now: ports.clock.now() });
      }
    }
    if (importedAny) await noteStore.flush();
  }
  async function runSnapshotCatchUp(): Promise<void> {
    const merged = await runCatchUpVault();
    if (merged && !halted && !verifier.isReadOnly()) await catchUpFetchedNotes(merged);
    await persistVaultSnapshot(); await reconcileView(true); contentFetcher.enqueueUnfetched();
  }
  async function maybeCompactOwner(): Promise<boolean> {
    if (halted || pendingJoinActive || (r2Mode && !members.state()?.owners.has(identity.deviceId))) return false;
    try { const res = await compactor.maybeCompact(); if (res.compacted && r2Mode) await refreshOwnerView(); return res.compacted; }
    catch (err) { ports.logger.warn('Background compaction failed', { error: errMsg(err) }); return false; }
  }
  async function runPostPollMaintenance(): Promise<void> {
    if (!r2Mode || halted || pendingJoinActive || !ports.platform.isOnline()) return;
    await refreshAdoptedCutoffs();
    if (!members.state()?.owners.has(identity.deviceId)) return;
    const compacted = await maybeCompactOwner();
    if (halted || !isForeground || !ports.platform.isOnline()) return;
    if (!compacted || cachedOwnerView === null) await refreshOwnerView();
    if (halted || cachedOwnerView === null) return;
    try { await gc.runCleanup(); } catch (err) { ports.logger.warn('Owner cleanup failed', { error: errMsg(err) }); }
  }

  const createMembers = (vId: string, id: DeviceIdentity): MemberService => createMemberService({
    vaultId: vId, objectStore: ports.objectStore, localStore: ports.localStore, secureStore: ports.secureStore,
    identity: id, random: ports.random, clock: ports.clock, pluginVersion, loroVersion,
    bucketAddress: options.bucketAddress, onHeartbeat: () => uploader.uploadHeartbeat(), logger: ports.logger,
  });
  const createGc = (vId: string, id: DeviceIdentity): OwnerGarbageCollector => new OwnerGarbageCollector({
    vaultId: vId, identity: id, objectStore: ports.objectStore, localStore: ports.localStore, platform: ports.platform,
    clock: ports.clock, logger: ports.logger, quarantine, getMemberState: () => members.state(),
    getOwnerView: () => cachedOwnerView, getKeyRing: () => members.getKeyRing(),
    getAdoptedCutoffs: () => ({ ...cachedAdoptedCutoffs }), isMemberLogLoaded: () => memberLogLoaded,
    isForeground: () => isForeground, random: ports.random, gcGraceDays, gcIntervalDays, storageQuotaGb,
    pluginVersion, loroVersion, onWarning: addWarning, onSyncHalted: handleSyncHalted, onGcLog: applyGcLog,
  });

  let members = createMembers(currentVaultId, identity);
  let r2Mode = members.state() !== null || members.getKeyRing() !== null;
  const authorResolver = createAuthorResolver(() => members.state());

  let noteStore = createNoteStore(identity.mainPeer);
  let diskBridge = createDiskBridge(currentVaultId, identity.deviceId);
  let uploader = createUploader(currentVaultId, identity);
  let poller = createPoller(currentVaultId, identity.deviceId);
  let compactor = createCompactor(currentVaultId, identity);
  let contentFetcher = createContentFetcher(currentVaultId);
  let gc = createGc(currentVaultId, identity);

  function activateR2Mode(): void {
    if (r2Mode) return;
    r2Mode = true; poller.stop(); uploader.stop();
    uploader = createUploader(currentVaultId, identity); poller = createPoller(currentVaultId, identity.deviceId);
    compactor = createCompactor(currentVaultId, identity); contentFetcher = createContentFetcher(currentVaultId);
    if (!isForeground) contentFetcher.onAppBackground();
    if (keepFullCopy) contentFetcher.setKeepFullCopy(true);
  }
  const bindMembersSubscription = (): void => {
    unsubMembers?.();
    unsubMembers = members.members$.subscribe((st) => { if (st !== null) { memberLogLoaded = true; activateR2Mode(); } });
  };
  const unsubQuarantine = quarantine.quarantine$.subscribe((e) => statusObservable.update({ quarantineCount: e.length }));
  const unsubStatus = statusObservable.subscribe((st) => {
    if (st.lastPollAt !== null && st.lastPollAt !== lastHandledPollAt && !inExplicitPoll && r2Mode && started && !halted && !pendingJoinActive) {
      lastHandledPollAt = st.lastPollAt; void runPostPollMaintenance();
    }
  });

  function createNoteStore(mainPeer: bigint): NoteStore {
    return new NoteStore({
      localStore: ports.localStore,
      mainPeer,
      clock: ports.clock,
      maxLruNoteDocs: settings.maxLruNoteDocs,
      onLocalUpdate: ({ docId, bytes, bridgeK }) => {
        if (bytes.length === 0) {
          return;
        }
        void outbox.append({ docId, bytes, ...(bridgeK !== undefined ? { bridgeK } : {}) }).then(() => {
          if (!pendingJoinActive && !halted) uploader.notifyLocalChange();
        });
      },
    });
  }

  function createDiskBridge(vId: string, devId: string): DiskBridge {
    return new DiskBridge({
      vaultId: vId,
      deviceId: devId,
      publicKey: identity.publicKey,
      vault,
      noteStore,
      disk: ports.disk,
      localStore: ports.localStore,
      editor: ports.editor,
      random: ports.random,
      filter: options.filter,
      blobReader: async (blobHash: string) =>
        currentVaultId.length > 0 ? contentFetcher.fetchBlob(blobHash) : null,
      onStageBlob: async ({ blobHash, blobBytes }) => {
        await outbox.append({
          docId: VAULT_DOC_ID,
          bytes: new Uint8Array(0),
          blobHash,
          blobBytes,
        });
        if (!pendingJoinActive && !halted) uploader.notifyLocalChange();
      },
      onNotice: (n) =>
        noticesEmitter.emit({
          kind: n.kind,
          path: n.path,
          message: n.message,
        }),
      onFetched: (docId) => {
        fetchedDocs.add(docId);
      },
    });
  }

  function createUploader(vId: string, id: DeviceIdentity): Uploader {
    return new Uploader({
      vaultId: vId,
      identity: id,
      vault,
      outbox,
      objectStore: ports.objectStore,
      localStore: ports.localStore,
      platform: ports.platform,
      clock: ports.clock,
      logger: ports.logger,
      status: statusObservable,
      pluginVersion,
      loroVersion,
      idleDelayMs: settings.idleUploadDelayMs,
      maxDelayMs: settings.maxUploadDelayMs,
      random: ports.random,
      isReadOnly: () => verifier.isReadOnly(),
      onBeforeOutboxRemove: async () => {
        await persistVaultSnapshot();
        await noteStore.flush();
        await compactor.recordBatches(1);
      },
      onNotice: (n) => noticesEmitter.emit({ kind: n.kind, message: n.message }),
      onSyncHalted: handleSyncHalted,
      ...(r2Mode ? { getMemberHeads: () => members.heads(), getKeyRing: () => members.getKeyRing(), getCurrentEpoch } : {}),
    });
  }

  function createPoller(vId: string, devId: string): Poller {
    return new Poller({
      vaultId: vId,
      deviceId: devId,
      vault,
      noteStore,
      objectStore: ports.objectStore,
      localStore: ports.localStore,
      platform: ports.platform,
      clock: ports.clock,
      logger: ports.logger,
      status: statusObservable,
      verifier,
      isFetched: (docId) => {
        if (fetchedDocs.has(docId)) {
          return true;
        }
        if (autoFetchOnPoll) {
          fetchedDocs.add(docId);
          return true;
        }
        return false;
      },
      pollIntervalSeconds: settings.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS,
      discoveryIntervalMs: settings.discoveryIntervalMs,
      onRemoteChanged: async (event) => {
        await persistVaultSnapshot();
        await noteStore.flush();
        await reconcileView(true);
        remoteChangedEmitter.emit(event);
        contentFetcher.enqueueUnfetched();
        await compactor.recordBatches(1);
        void maybeCompactOwner();
      },
      onNotice: (n) => noticesEmitter.emit({ kind: n.kind, message: n.message }),
      onWarning: addWarning,
      onClearWarning: clearWarning,
      onSyncHalted: handleSyncHalted,
      getGlobalCovered: () => (cachedOwnerView ? computeGlobalCovered(cachedOwnerView) : {}),
      getOwnerView: () => cachedOwnerView,
      ...(r2Mode ? {
        memberService: members, quarantine, uploadHeartbeat: (o) => uploader.uploadHeartbeat(o),
        onNeedsNewEpoch: () => members.reepochIfNeeded(),
        onSnapshotCatchUpNeeded: runSnapshotCatchUp,
      } : {}),
    });
  }

  function createCompactor(vId: string, id: DeviceIdentity): Compactor {
    return new Compactor({
      vaultId: vId,
      identity: id,
      vault,
      noteStore,
      outbox,
      objectStore: ports.objectStore,
      localStore: ports.localStore,
      platform: ports.platform,
      clock: ports.clock,
      logger: ports.logger,
      verifier,
      getFetchedDocs: () => fetchedDocs,
      pluginVersion,
      loroVersion,
      random: ports.random,
      ...r2SyncDeps(),
    });
  }

  function createContentFetcher(vId: string): ContentFetcher {
    return new ContentFetcher({
      vaultId: vId,
      vault,
      noteStore,
      outbox,
      objectStore: ports.objectStore,
      localStore: ports.localStore,
      platform: ports.platform,
      logger: ports.logger,
      verifier,
      getFetchedDocs: () => fetchedDocs,
      markFetched: (docId) => {
        fetchedDocs.add(docId);
      },
      unmarkFetched: (docId) => {
        fetchedDocs.delete(docId);
      },
      onViewInvalidated: async () => {
        await reconcileView(false);
      },
      onQueueChange: (state) => {
        queueStore.set(state);
      },
      onNotice: (n) => {
        noticesEmitter.emit({
          kind: n.kind,
          docId: n.docId,
          path: n.path,
          message: n.message,
        });
      },
      clock: ports.clock,
      random: ports.random,
      ...r2SyncDeps(),
    });
  }

  function bindVaultLocalUpdates(): void {
    if (unsubVaultUpdates) {
      unsubVaultUpdates();
      unsubVaultUpdates = null;
    }
    unsubVaultUpdates = vault.subscribeLocalUpdates((bytes) => {
      if (bytes.length === 0) {
        return;
      }
      void outbox.append({ docId: VAULT_DOC_ID, bytes }).then(() => {
        if (!pendingJoinActive && !halted) uploader.notifyLocalChange();
      });
    });
  }

  async function persistVaultSnapshot(): Promise<void> {
    const snapshot = vault.export('snapshot');
    await ports.localStore.put('meta', VAULT_SNAPSHOT_META_KEY, snapshot);
  }

  async function loadFetchedDocsFromBases(): Promise<void> {
    const baseEntries = await ports.localStore.entries<BaseRecord>('bases');
    for (const [, base] of baseEntries) {
      if (!base.placeholder) {
        fetchedDocs.add(base.docId);
      }
    }
  }

  async function replayPendingOutboxIntoModels(): Promise<void> {
    const pending = await outbox.peekAll();
    if (pending.length === 0) {
      return;
    }
    const vaultParts: Uint8Array[] = [];
    const notePartsByDoc = new Map<string, Uint8Array[]>();

    for (const entry of pending) {
      if (entry.bytes.length === 0) {
        continue;
      }
      if (entry.docId === VAULT_DOC_ID) {
        vaultParts.push(entry.bytes);
      } else {
        const list = notePartsByDoc.get(entry.docId);
        if (list) {
          list.push(entry.bytes);
        } else {
          notePartsByDoc.set(entry.docId, [entry.bytes]);
        }
      }
    }

    if (vaultParts.length > 0) {
      vault.importBatch(vaultParts);
    }
    for (const [docId, slices] of notePartsByDoc.entries()) {
      fetchedDocs.add(docId);
      await noteStore.importBatch(docId, slices);
    }
  }

  async function reconcileView(emitNotices: boolean): Promise<ComputedView> {
    const nextView = computeView(
      vault,
      fetchedDocs,
      emitNotices ? currentView : undefined,
    );
    if (emitNotices) {
      for (const notice of nextView.notices) {
        noticesEmitter.emit({
          kind: notice.kind,
          docId: notice.docId,
          path: notice.diskPath,
          message: notice.message,
        });
      }
    }
    await diskBridge.applyView(nextView);
    currentView = nextView;
    return nextView;
  }

  async function resolveDocIdForPath(path: string): Promise<string | undefined> {
    const base = await ports.localStore.get<BaseRecord>('bases', path);
    if (base) {
      return base.docId;
    }
    const view = currentView ?? computeView(vault, fetchedDocs);
    return view.entries.get(path)?.docId;
  }

  async function runPollerPollNow(fromForeground = false): Promise<PollResult> {
    if (r2Mode && !halted && !pendingJoinActive && ports.platform.isOnline()) {
      await refreshKeyRing(); if (!halted) await refreshOwnerView();
      if (halted) return { batchesImported: 0, vaultChanged: false, changedDocIds: [], discoveredDevices: [], hadError: haltedReason === 'auth-denied' };
    }
    inExplicitPoll = true;
    let res: PollResult;
    try { res = fromForeground ? await poller.onAppForeground() : await poller.pollNow(); }
    finally { inExplicitPoll = false; lastHandledPollAt = statusObservable.get().lastPollAt; }
    if (!res.hadError && r2Mode && !halted && !pendingJoinActive) await runPostPollMaintenance();
    return res;
  }
  async function startActiveSyncLoop(): Promise<void> {
    if (!currentVaultId || halted) return;
    await uploader.start();
    if (halted) return;
    poller.start();
    await runPollerPollNow(false);
    if (!halted && keepFullCopy) contentFetcher.setKeepFullCopy(true);
  }
  const schedulePendingJoinCheck = (): void => {
    if (!started || !pendingJoinActive || !isForeground || halted) return;
    clearPendingJoinTimer();
    pendingJoinTimer = ports.clock.setTimeout(() => { pendingJoinTimer = null; void runPendingJoinCheck(); }, PENDING_JOIN_POLL_INTERVAL_MS);
  };
  function runPendingJoinCheck(): Promise<void> {
    if (pendingJoinInFlight) return pendingJoinInFlight;
    const expire = () => { pendingJoinActive = false; clearPendingJoinTimer(); noticesEmitter.emit({ kind: 'info', message: 'Invite expired — ask an owner for a new code' }); };
    const run = (async () => {
      if (!started || !pendingJoinActive || halted) return;
      const pending = await members.pendingJoinStatus();
      if (!pending) { pendingJoinActive = false; clearPendingJoinTimer(); return; }
      if (!ports.platform.isOnline()) { if (ports.clock.now() >= pending.expiresAt) expire(); else schedulePendingJoinCheck(); return; }
      try {
        const status = await members.checkGrantOnce();
        if (status === 'approved') {
          pendingJoinActive = false; clearPendingJoinTimer(); activateR2Mode();
          if (isSelfRemoved(members.state())) { handleSyncHalted('removed'); return; }
          try { await runCatchUpVault(); } catch (err) {
            if (isAuthDenied(err)) { handleSyncHalted('auth-denied'); return; }
            ports.logger.warn('Post-approval catch-up failed; continuing with poll', { error: errMsg(err) });
          }
          await loadFetchedDocsFromBases(); await persistVaultSnapshot(); await reconcileView(false);
          await refreshLatestGcLog(); await startActiveSyncLoop();
          return;
        }
        if (status === 'expired') { expire(); return; }
      } catch (err) {
        if (isAuthDenied(err)) { handleSyncHalted('auth-denied'); return; }
        ports.logger.warn('Pending join grant check failed', { error: errMsg(err) });
      }
      schedulePendingJoinCheck();
    })().finally(() => { if (pendingJoinInFlight === run) pendingJoinInFlight = null; });
    return (pendingJoinInFlight = run);
  }

  bindVaultLocalUpdates();
  bindMembersSubscription();

  const core: SyncCore = {
    get deviceId(): string {
      return identity.deviceId;
    },
    get peerId(): string {
      return identity.mainPeer.toString();
    },
    get vaultId(): string {
      return currentVaultId;
    },
    get vault(): VaultModel {
      return vault;
    },
    get noteStore(): NoteStore {
      return noteStore;
    },
    get outbox(): Outbox {
      return outbox;
    },
    get diskBridge(): DiskBridge {
      return diskBridge;
    },
    get compactor(): Compactor {
      return compactor;
    },
    get contentFetcher(): ContentFetcher {
      return contentFetcher;
    },
    get members(): MemberService {
      return members;
    },
    logBuffer,
    status$: statusObservable,
    notices$: noticesEmitter,
    remoteChanged$: remoteChangedEmitter,
    queue$: queueStore,
    quarantine$: quarantine.quarantine$,
    warnings$: warningsStore,

    async start(): Promise<void> {
      if (started) {
        return;
      }
      started = true;

      await logBuffer.load(ports.localStore);
      logBuffer.startFlush(ports.localStore);
      await quarantine.load();

      const pendingJoin = currentVaultId.length > 0 ? await members.pendingJoinStatus() : null;
      let selfRemoved = false;
      if (pendingJoin !== null) {
        activateR2Mode(); pendingJoinActive = true;
      } else if (currentVaultId.length > 0) {
        let st = members.state() ?? (await members.load());
        const pinned = await ports.localStore.get<string>('meta', META_GENESIS_HASH_KEY);
        if (st !== null || members.getKeyRing() !== null || (typeof pinned === 'string' && pinned.length > 0)) {
          activateR2Mode(); await refreshAdoptedCutoffs();
          if (st === null && ports.platform.isOnline()) {
            try { const res = await members.refreshMemberLog(); handleMemberRefresh(res); st = res.state; }
            catch (err) {
              if (isAuthDenied(err)) { handleSyncHalted('auth-denied'); return; }
              ports.logger.warn('Initial member log refresh failed', { error: errMsg(err) });
            }
          }
          selfRemoved = isSelfRemoved(st);
        }
      }

      const savedVault = await ports.localStore.get<Uint8Array>('meta', VAULT_SNAPSHOT_META_KEY);
      if (savedVault && savedVault.length > 0) {
        vault.import(savedVault);
      } else if (!pendingJoinActive && !selfRemoved && !halted && currentVaultId.length > 0 && ports.platform.isOnline()) {
        // Fresh device or cleared IndexedDB: catch up vault doc from merged manifest + tail
        try {
          await runCatchUpVault();
        } catch (err) {
          if (isAuthDenied(err)) { handleSyncHalted('auth-denied'); return; }
          ports.logger.warn('Initial catch-up failed; continuing with regular poll', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      await loadFetchedDocsFromBases();
      await replayPendingOutboxIntoModels();

      // Reconcile offline/external disk changes against stored bases (CUJ 4)
      await diskBridge.startupScan();
      if (currentDeviceName.length > 0 && currentDevicePlatform) {
        vault.setDeviceProfile(
          identity.mainPeer.toString(),
          currentDeviceName,
          currentDevicePlatform,
          ports.clock.now(),
        );
      }
      await persistVaultSnapshot();

      // Compute initial view (no transition notices on initial load)
      await reconcileView(false);

      if (selfRemoved) { handleSyncHalted('removed'); return; }
      if (pendingJoinActive) { if (isForeground) await runPendingJoinCheck(); return; }
      if (currentVaultId.length > 0 && !halted) {
        if (r2Mode && ports.platform.isOnline()) {
          await refreshLatestGcLog();
        }
        await startActiveSyncLoop();
      }
    },

    async stop(): Promise<void> {
      if (!started) {
        return;
      }
      started = false;
      pendingJoinActive = false; clearPendingJoinTimer();
      poller.stop();
      uploader.stop();
      compactor.stop(); gc.stop();
      if (unsubVaultUpdates) {
        unsubVaultUpdates();
        unsubVaultUpdates = null;
      }
      unsubMembers?.(); unsubMembers = null; unsubQuarantine(); unsubStatus();
      await outbox.drain();
      await persistVaultSnapshot();
      await noteStore.close();
      logBuffer.stopFlush();
      await logBuffer.flush(ports.localStore);
    },

    async createVault(explicitVaultId?: string): Promise<CreateVaultResult> {
      const targetVaultId =
        explicitVaultId && explicitVaultId.length > 0
          ? explicitVaultId
          : currentVaultId.length > 0
            ? currentVaultId
            : generateVaultId(ports.random);

      const createdAt = ports.clock.now();
      const payload: VaultJson = {
        formatVersion: FORMAT_VERSION,
        vaultId: targetVaultId,
        createdAt,
      };
      const body = textEncoder.encode(JSON.stringify(payload, null, 2));
      const key = vaultJsonKey(targetVaultId);
      const putRes = await putCreateOnly(ports.objectStore, ports.localStore, key, body, {
        logger: ports.logger,
      });

      if (targetVaultId !== currentVaultId) {
        currentVaultId = targetVaultId;
        identity = loadOrCreate(ports.secureStore, ports.random);
        await noteStore.close();
        vault = new VaultModel(identity.mainPeer);
        bindVaultLocalUpdates();
        members = createMembers(currentVaultId, identity);
        r2Mode = members.state() !== null || members.getKeyRing() !== null;
        cachedOwnerView = null; lastGcLog = null; memberLogLoaded = false;
        noteStore = createNoteStore(identity.mainPeer);
        diskBridge = createDiskBridge(currentVaultId, identity.deviceId);
        uploader = createUploader(currentVaultId, identity);
        poller = createPoller(currentVaultId, identity.deviceId);
        compactor = createCompactor(currentVaultId, identity);
        contentFetcher = createContentFetcher(currentVaultId);
        gc = createGc(currentVaultId, identity);
        bindMembersSubscription();
      }

      await diskBridge.startupScan();
      if (currentDeviceName.length > 0 && currentDevicePlatform) {
        vault.setDeviceProfile(
          identity.mainPeer.toString(),
          currentDeviceName,
          currentDevicePlatform,
          ports.clock.now(),
        );
      }
      await persistVaultSnapshot();
      await reconcileView(false);
      await uploader.flushNow();

      return {
        vaultId: currentVaultId,
        createdAt,
        alreadyExisted: putRes === 'exists',
      };
    },

    setDeviceProfile(name: string, platform: DevicePlatform): boolean {
      const trimmed = name.trim();
      if (trimmed.length === 0) {
        return false;
      }
      currentDeviceName = trimmed;
      currentDevicePlatform = platform;
      const changed = vault.setDeviceProfile(
        identity.mainPeer.toString(),
        trimmed,
        platform,
        ports.clock.now(),
      );
      if (changed) {
        void persistVaultSnapshot();
      }
      return changed;
    },

    async onAppBackground(): Promise<void> {
      isForeground = false; clearPendingJoinTimer();
      contentFetcher.onAppBackground();
      poller.onAppBackground();
      if (!pendingJoinActive && !halted) {
        await uploader.onAppBackground();
      }
      await persistVaultSnapshot();
      await noteStore.flush();
      await logBuffer.flush(ports.localStore);
    },

    async onAppForeground(): Promise<void> {
      isForeground = true;
      if (halted) return;
      if (pendingJoinActive) { await runPendingJoinCheck(); return; }
      contentFetcher.onAppForeground();
      if (currentVaultId.length === 0) {
        return;
      }
      await runPollerPollNow(true);
      if (halted) return;
      if ((await outbox.count()) > 0) {
        await uploader.flushNow();
      }
      if (!r2Mode) void maybeCompactOwner();
      else if (!members.state()?.owners.has(identity.deviceId)) await refreshLatestGcLog();
    },

    async flushNow(): Promise<UploadResult> {
      await outbox.drain();
      await persistVaultSnapshot();
      await noteStore.flush();
      if (halted || pendingJoinActive) return { uploaded: false, entryCount: 0, blobCount: 0 };
      return uploader.flushNow();
    },

    async pollNow(): Promise<PollResult> {
      if (halted || pendingJoinActive) {
        return { batchesImported: 0, vaultChanged: false, changedDocIds: [], discoveredDevices: [], hadError: false };
      }
      return runPollerPollNow(false);
    },

    async compactNow(): Promise<CompactionResult> {
      if (halted || pendingJoinActive) {
        return { compacted: false, reason: halted ? 'halted' : 'pending-join', compactedDocIds: [] };
      }
      if (currentVaultId.length === 0) {
        return {
          compacted: false,
          reason: 'vault-not-configured',
          compactedDocIds: [],
        };
      }
      if (verifier.isReadOnly()) {
        return {
          compacted: false,
          reason: 'read-only',
          compactedDocIds: [],
        };
      }
      if (!ports.platform.isOnline()) {
        return {
          compacted: false,
          reason: 'offline',
          compactedDocIds: [],
        };
      }
      await outbox.drain();
      if ((await outbox.count()) > 0) {
        await persistVaultSnapshot();
        await noteStore.flush();
        const uploadRes = await uploader.flushNow();
        await outbox.drain();
        if (!uploadRes.uploaded && (await outbox.count()) > 0) {
          if (verifier.isReadOnly()) {
            return {
              compacted: false,
              reason: 'read-only',
              compactedDocIds: [],
            };
          }
          if (!ports.platform.isOnline()) {
            return {
              compacted: false,
              reason: 'offline',
              compactedDocIds: [],
            };
          }
          return {
            compacted: false,
            reason: 'upload-failed',
            compactedDocIds: [],
          };
        }
      }
      if (r2Mode) await refreshAdoptedCutoffs();
      const res = await compactor.compact({ force: true });
      if (res.compacted && r2Mode) await refreshOwnerView();
      return res;
    },

    async retryQuarantine(): Promise<void> {
      if (!r2Mode || halted || pendingJoinActive || !currentVaultId || !ports.platform.isOnline()) return;
      try {
        handleMemberRefresh(await members.refreshMemberLog());
        if (halted) return;
        await refreshOwnerView();
        if (halted) return;
        await poller.recheckQuarantine();
        if (!halted) await poller.retryMissing();
        await refreshAdoptedCutoffs();
      } catch (err) {
        if (isAuthDenied(err)) { handleSyncHalted('auth-denied'); return; }
        throw err;
      }
    },

    resolveAuthor(peer: bigint): HistoryAuthor {
      return authorResolver(peer);
    },

    async onDiskChange(path: string): Promise<void> {
      await diskBridge.onDiskChange(path);
      await outbox.drain();
      await persistVaultSnapshot();
    },

    async onDiskBatch(events: DiskEvent[]): Promise<void> {
      await diskBridge.onDiskBatch(events);
      await outbox.drain();
      await persistVaultSnapshot();
    },

    getView(): ComputedView {
      return currentView ?? computeView(vault, fetchedDocs);
    },

    async fetch(path: string): Promise<void> {
      const docId = await resolveDocIdForPath(path);
      if (!docId) {
        return;
      }
      if (r2Mode) await refreshAdoptedCutoffs();
      await contentFetcher.fetch(docId);
    },

    async freeUpSpace(paths: string[]): Promise<FreeUpSpaceResult> {
      const view = currentView ?? computeView(vault, fetchedDocs);
      const pathByDocId = new Map<string, string>();
      const docIds: string[] = [];

      for (const rawPath of paths) {
        const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (normalized.length === 0) continue;

        const exact = view.entries.get(normalized);
        if (exact) {
          if (!pathByDocId.has(exact.docId)) {
            pathByDocId.set(exact.docId, exact.diskPath);
            docIds.push(exact.docId);
          }
          continue;
        }

        // Folder prefix match
        const prefix = `${normalized}/`;
        for (const entry of view.entries.values()) {
          if (entry.diskPath.startsWith(prefix) && !pathByDocId.has(entry.docId)) {
            pathByDocId.set(entry.docId, entry.diskPath);
            docIds.push(entry.docId);
          }
        }
      }

      const res = await contentFetcher.freeUpSpace(docIds);
      return {
        freed: res.freed.map((id) => pathByDocId.get(id) ?? id),
        skipped: res.skipped.map((id) => pathByDocId.get(id) ?? id),
      };
    },

    setKeepFullCopy(enabled: boolean): void {
      keepFullCopy = enabled;
      contentFetcher.setKeepFullCopy(enabled);
    },

    async checkBucket(): Promise<BucketCheckResult> {
      const errors: string[] = [];
      let listStatus: 'pass' | 'fail' = 'pass';
      let getStatus: 'pass' | 'fail' | 'skipped' = 'skipped';
      let vaultJsonStatus: 'found' | 'missing' | 'invalid' | 'skipped' = 'skipped';

      const listPrefix = currentVaultId.length > 0 ? `${currentVaultId}/` : '';
      try {
        await ports.objectStore.list(listPrefix, { max: 1 });
      } catch (err) {
        listStatus = 'fail';
        const statusCode = err instanceof ObjectStoreError ? err.status : undefined;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`list failed${statusCode !== undefined ? ` (HTTP ${statusCode})` : ''}: ${msg}`);
      }

      if (currentVaultId.length > 0) {
        try {
          const raw = await ports.objectStore.get(vaultJsonKey(currentVaultId));
          getStatus = 'pass';
          if (raw === null) {
            vaultJsonStatus = 'missing';
          } else {
            try {
              const parsed = JSON.parse(textDecoder.decode(raw)) as Partial<VaultJson>;
              if (
                typeof parsed === 'object' &&
                parsed !== null &&
                typeof parsed.vaultId === 'string' &&
                typeof parsed.formatVersion === 'number'
              ) {
                vaultJsonStatus = 'found';
              } else {
                vaultJsonStatus = 'invalid';
                errors.push('vault.json is missing required fields');
              }
            } catch {
              vaultJsonStatus = 'invalid';
              errors.push('vault.json is not valid JSON');
            }
          }
        } catch (err) {
          getStatus = 'fail';
          const statusCode = err instanceof ObjectStoreError ? err.status : undefined;
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`get vault.json failed${statusCode !== undefined ? ` (HTTP ${statusCode})` : ''}: ${msg}`);
        }
      }

      let metadata: BucketMetadata = {
        versioning: 'unknown',
        lifecycle: 'unknown',
        hiddenVersionDays: null,
      };
      try {
        metadata = await ports.objectStore.getBucketMetadata(
          currentVaultId.length > 0 ? `${currentVaultId}/` : undefined,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ports.logger.debug('getBucketMetadata failed during checkBucket', { error: msg });
      }

      const cachedCond = await ports.localStore.get<boolean>('meta', META_CONDITIONAL_PUT_KEY);
      const conditionalPut: 'supported' | 'fallback' | 'unknown' =
        cachedCond === true ? 'supported' : cachedCond === false ? 'fallback' : 'unknown';
      const warnings = computeBucketWarnings(metadata);

      return {
        ok: listStatus === 'pass' && getStatus !== 'fail' && vaultJsonStatus !== 'invalid',
        list: listStatus,
        get: getStatus,
        vaultJson: vaultJsonStatus,
        conditionalPut,
        metadata,
        warnings,
        errors,
      };
    },

    async exportDiagnostics(redact = true): Promise<string> {
      const currentStatus = statusObservable.get();
      const outboxCount = await outbox.count();
      const st = members.state();
      const quarantineReasonCounts: Record<string, number> = {};
      for (const e of quarantine.list()) quarantineReasonCounts[e.reason] = (quarantineReasonCounts[e.reason] ?? 0) + 1;
      const ignoredManifests = Array.from(warningsMap.values())
        .filter((w) => w.kind === 'ignored-manifest')
        .map((w) => ({ id: w.id, ...(w.key ? { key: w.key } : {}), detectedAt: w.detectedAt }));
      const gcEntry = lastGcLog ?? (await ports.localStore.get<VerifiedGcLogEntry>('meta', META_LAST_GC_LOG_KEY)) ?? null;
      return logBuffer.export(redact, {
        deviceId: identity.deviceId,
        vaultId: currentVaultId,
        pluginVersion,
        loroVersion,
        formatVersion: FORMAT_VERSION,
        keepFullCopy,
        outboxCount,
        lastConfirmedUploadAt: currentStatus.lastConfirmedUploadAt,
        lastPollAt: currentStatus.lastPollAt,
        lastError: currentStatus.lastError,
        readOnlyReason: currentStatus.readOnlyReason ?? null,
        syncHaltedReason: currentStatus.syncHaltedReason ?? null,
        quarantineCount: currentStatus.quarantineCount ?? 0,
        lastOwnerSnapshotAt: currentStatus.lastOwnerSnapshotAt ?? null,
        storage: currentStatus.storage ?? null,
        memberCounts: st ? {
          persons: st.persons.size, knownDevices: st.knownDevices.size, activeDevices: st.activeDevices.size,
          owners: st.owners.size, removedDevices: Object.keys(st.removed).length, epoch: st.epoch.n,
          hasRecoveryKey: st.recoveryPublicKey !== undefined,
        } : null,
        quarantineReasonCounts,
        ignoredManifests,
        lastCleanup: gcEntry ? {
          key: gcEntry.key, ownerDeviceId: gcEntry.ownerDeviceId, at: gcEntry.at,
          deletedCountsByPrefix: { ...gcEntry.payload.deletedCountsByPrefix },
          deletedBytes: gcEntry.payload.deletedBytes, usage: { ...gcEntry.payload.usage },
          ...(gcEntry.payload.usageTruncated ? { usageTruncated: true } : {}),
        } : null,
      });
    },

    async history(path: string): Promise<unknown[]> {
      if (!options.historyProvider) {
        return [];
      }
      const docId = await resolveDocIdForPath(path);
      if (!docId) {
        return [];
      }
      return options.historyProvider.getHistory(docId);
    },

    async revert(path: string, frontier: OpId[]): Promise<void> {
      if (!options.historyProvider) {
        return;
      }
      const docId = await resolveDocIdForPath(path);
      if (!docId) {
        return;
      }
      await options.historyProvider.revert(docId, frontier);
      await outbox.drain();
      await reconcileView(false);
    },
  };

  return core;
}
