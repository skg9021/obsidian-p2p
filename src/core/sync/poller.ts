import { MemberState, needsNewEpoch } from '../members/log';
import type { MemberService } from '../members/service';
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
import { BackupStatusObservable, SyncHaltedReason, SyncWarning } from './diagnostics';
import { BatchPart, DecodedEnvelope, VAULT_DOC_ID, decodeEnvelope, parseSeq, updateKey, verifyEnvelope } from './envelope';
import type { Quarantine, QuarantineEntry, QuarantineRecheckOutcome } from './quarantine';
import {
  compareLex,
  extractSegmentAfterPrefix,
  listAllKeys,
  listAllPrefixes,
} from './store-utils';
import { BatchVerifier } from './verifier';
import { OwnerViewEntries, checkDivergence } from './content-fetcher';

export const DEFAULT_POLL_INTERVAL_SECONDS = 90;
export const DEVICE_DISCOVERY_INTERVAL_MS = 15 * 60 * 1000;
export const JOIN_REQUESTS_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
export const DOC_BATCHES_META_KEY = 'docBatches';
export const POLLER_DEVICES_META_KEY = 'poller:devices';
export const META_CONTIGUOUS_ACCEPTED_SEQ_KEY = 'contiguousAcceptedSeq';
export const META_MISSING_SEQS_KEY = 'missingSeqs';
export const META_ADOPTED_CUTOFFS_KEY = 'adoptedCutoffs';
export const RESTORE_HIDDEN_FILE_HELP_PATH = 'docs/help/restore-hidden-file.md';

const META_HIGHEST_ACCEPTED_SEQ_KEY = 'poller:highestAcceptedSeq';
const NOTICE_RATE_LIMIT_MS = 60_000;
const MAX_GAP_TRACK = 1000;
const MAX_RECHECK_ROUNDS = 10;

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
  joinRequestsIntervalMs?: number;
  onRemoteChanged?: (event: RemoteChangedEvent) => Promise<void> | void;
  onNotice?: (notice: PollerNotice) => void;
  memberService?: MemberService;
  quarantine?: Quarantine;
  uploadHeartbeat?: (opts?: { adopts?: Record<string, number> }) => Promise<void>;
  getGlobalCovered?: () => Record<string, number>;
  getOwnerView?: () => OwnerViewEntries | null;
  onNeedsNewEpoch?: () => Promise<void>;
  onSyncHalted?: (reason: SyncHaltedReason) => void;
  onWarning?: (warning: SyncWarning) => void;
  onClearWarning?: (id: string) => void;
  onSnapshotCatchUpNeeded?: () => Promise<void>;
}

interface PollCycleContext {
  batchesImported: number; vaultChanged: boolean; changedDocIds: Set<string>;
  onDemandRefreshed: boolean; stateChanged: boolean; adoptedCutoffsChanged: boolean; halted: boolean;
}
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isSafeKey = (k: string): boolean => k.length > 0 && k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const readSeqMap = (raw: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) for (const [k, v] of Object.entries(raw)) if (isSafeKey(k) && isNonNegInt(v)) out[k] = v;
  return out;
};
const readMissingMap = (raw: unknown): Record<string, number[]> => {
  const out: Record<string, number[]> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) for (const [k, v] of Object.entries(raw)) {
    const s = isSafeKey(k) && Array.isArray(v) ? Array.from(new Set(v.filter((n): n is number => isNonNegInt(n) && n > 0))).sort((a, b) => a - b) : [];
    if (s.length) out[k] = s;
  }
  return out;
};

export function pollerCursorMetaKey(remoteDeviceId: string): string {
  return `poller:cursor:${remoteDeviceId}`;
}

export function pollerIndexedFromMetaKey(remoteDeviceId: string): string {
  return `poller:indexedFrom:${remoteDeviceId}`;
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
  private readonly opts: PollerOptions;

  private running = false;
  private pollTimer: unknown = null;
  private lastDiscoveryAt: number | null = null;
  private knownDevices = new Set<string>();
  private devicesLoadedFromMeta = false;
  private inFlightPoll: Promise<PollResult> | null = null;
  private readonly lastNoticeAtByKey = new Map<string, number>();
  private r2 = {
    loaded: false, lastJoinAt: null as number | null, lastStateKey: null as string | null,
    contig: {} as Record<string, number>, highest: {} as Record<string, number>,
    missing: {} as Record<string, number[]>, adopted: {} as Record<string, number>,
  };

  constructor(opts: PollerOptions) {
    this.opts = opts;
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
    const prefixes = await listAllPrefixes(this.objectStore, updatesPrefix);

    for (const prefix of prefixes) {
      const remoteId = extractSegmentAfterPrefix(updatesPrefix, prefix);
      if (remoteId && remoteId !== this.deviceId) {
        this.knownDevices.add(remoteId);
      }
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
    return listAllKeys(this.objectStore, prefix, cursor);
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

  private async runR2Action<T>(fallback: T, fn: (ctx: PollCycleContext) => Promise<T>): Promise<T> {
    const ms = this.opts.memberService;
    if (!ms || this.verifier.isReadOnly() || !this.platform.isOnline()) return fallback;
    const ctx: PollCycleContext = { batchesImported: 0, vaultChanged: false, changedDocIds: new Set(), onDemandRefreshed: false, stateChanged: false, adoptedCutoffsChanged: false, halted: false };
    try {
      await this.ensureR2StateLoaded();
      const state = ms.state() ?? (await ms.load());
      if (!state || this.haltIfSelfRemoved(state, ctx)) return fallback;
      const res = await fn(ctx);
      if (!ctx.halted && (ctx.stateChanged || ctx.adoptedCutoffsChanged)) await this.handleStateOrAdoptionChange(ctx);
      if (!ctx.halted && (ctx.vaultChanged || ctx.changedDocIds.size > 0)) await this.onRemoteChanged?.({ vaultChanged: ctx.vaultChanged, docIds: Array.from(ctx.changedDocIds) });
      return res;
    } catch (err) { this.handlePollError(err); return fallback; }
  }
  retryMissing(): Promise<number> { return this.runR2Action(0, async (ctx) => { await this.runRetryMissing(ctx); return ctx.batchesImported; }); }
  recheckQuarantine(): Promise<string[]> { return this.opts.quarantine ? this.runR2Action([], (ctx) => this.runRecheckQuarantine(ctx)) : Promise.resolve([]); }
  private async ensureR2StateLoaded(): Promise<void> {
    if (this.r2.loaded) return;
    const [c, h, m, a] = await Promise.all([META_CONTIGUOUS_ACCEPTED_SEQ_KEY, META_HIGHEST_ACCEPTED_SEQ_KEY, META_MISSING_SEQS_KEY, META_ADOPTED_CUTOFFS_KEY].map((k) => this.localStore.get('meta', k)));
    this.r2.contig = readSeqMap(c); this.r2.highest = readSeqMap(h);
    for (const [d, seq] of Object.entries(this.r2.contig)) this.r2.highest[d] = Math.max(this.r2.highest[d] ?? 0, seq);
    this.r2.missing = readMissingMap(m); this.r2.adopted = readSeqMap(a); await this.opts.quarantine?.load(); this.r2.loaded = true;
  }
  private effectiveCutoff(state: MemberState, id: string): number | null {
    return hasOwn(state.removed, id) ? Math.max(state.removed[id].cutoff, hasOwn(this.r2.adopted, id) ? this.r2.adopted[id] : 0) : null;
  }
  private getTargetDevices(state: MemberState): string[] {
    const targets = new Set<string>();
    for (const id of state.activeDevices) if (id !== this.deviceId) targets.add(id);
    for (const id of Object.keys(state.removed)) { const eff = id !== this.deviceId ? this.effectiveCutoff(state, id) : null; if (eff !== null && (this.r2.contig[id] ?? 0) < eff) targets.add(id); }
    return Array.from(targets).sort(compareLex);
  }
  private computeStateKey(state: MemberState | null): string | null {
    const ms = this.opts.memberService; if (!state || !ms) return null;
    const rm = Object.keys(state.removed).sort(compareLex).map((d) => `${d}:${state.removed[d].cutoff}:${state.removed[d].removalEpoch}`).join(',');
    const ep = (ms.getKeyRing()?.secrets ?? []).map((s) => s.epoch).sort((a, b) => a - b).join(',');
    return `${state.genesisHash}|${state.epoch.n}|${state.epoch.entryHash}|${ms.heads().join(',')}|${Array.from(state.activeDevices).sort(compareLex).join(',')}|${rm}|${ep}`;
  }
  private haltIfSelfRemoved(state: MemberState | null, ctx: PollCycleContext): boolean {
    if (!state || !hasOwn(state.removed, this.deviceId)) return false;
    ctx.halted = true; this.stop(); this.opts.onSyncHalted?.('removed'); return true;
  }
  private emitWarn(kind: SyncWarning['kind'], id: string, message: string, key?: string, helpPath?: string): void {
    this.opts.onWarning?.({ id, kind, message, ...(key ? { key } : {}), ...(helpPath ? { helpPath } : {}), detectedAt: this.clock.now() });
  }
  private async recomputeContiguous(deviceIds: Iterable<string>, persistHighest = false): Promise<void> {
    const lowestQ = this.opts.quarantine?.lowestSeqByDevice() ?? {}; let dirty = false;
    for (const d of deviceIds) {
      let next = this.r2.highest[d] ?? 0;
      if (hasOwn(lowestQ, d)) next = Math.min(next, Math.max(0, lowestQ[d] - 1));
      if (this.r2.missing[d]?.length) next = Math.min(next, Math.max(0, this.r2.missing[d][0] - 1));
      if (this.r2.contig[d] !== next) { this.r2.contig[d] = next; dirty = true; }
    }
    if (dirty) await this.localStore.put('meta', META_CONTIGUOUS_ACCEPTED_SEQ_KEY, { ...this.r2.contig });
    if (persistHighest) await this.localStore.put('meta', META_HIGHEST_ACCEPTED_SEQ_KEY, { ...this.r2.highest });
  }
  private async refreshMemberLogForPoll(ctx: PollCycleContext): Promise<MemberState | null> {
    const res = await this.opts.memberService!.refreshMemberLog();
    if (this.haltIfSelfRemoved(res.state, ctx)) return res.state;
    for (const inv of res.invalid) if (inv.reason !== 'no-key') this.emitWarn('invalid-member-log', `invalid-member-log:${inv.hash || inv.reason}`, `Ignored invalid member-log entry (${inv.reason})`);
    const k = this.computeStateKey(res.state); if (res.changed || k !== this.r2.lastStateKey) { this.r2.lastStateKey = k; ctx.stateChanged = true; }
    return res.state;
  }
  private async runDivergenceCheck(docId: string): Promise<void> {
    const ownerView = this.opts.getOwnerView?.();
    if (!ownerView || !ownerView.has(docId)) return;
    checkDivergence({ docId, doc: await this.noteStore.get(docId), ownerView, vault: this.vault, logger: this.logger, onWarning: this.opts.onWarning, now: this.clock.now() });
  }
  private async importBatchParts(parts: readonly BatchPart[], payload: Uint8Array, remoteId: string, seq: number, ctx: PollCycleContext): Promise<void> {
    const byDoc = new Map<string, Uint8Array[]>();
    for (const p of parts) { const s = payload.subarray(p.offset, p.offset + p.length), l = byDoc.get(p.docId); if (l) l.push(s); else byDoc.set(p.docId, [s]); }
    if (byDoc.size > 0) await this.recordDocBatches(byDoc.keys(), remoteId, seq);
    const vs = byDoc.get(VAULT_DOC_ID); if (vs?.length) { this.vault.importBatch(vs); ctx.vaultChanged = true; }
    for (const [docId, slices] of byDoc) if (docId !== VAULT_DOC_ID && slices.length > 0 && (await this.isFetched(docId))) { await this.noteStore.importBatch(docId, slices); ctx.changedDocIds.add(docId); await this.runDivergenceCheck(docId); }
  }
  private async handleCoveredGap(remoteId: string, covered: number): Promise<void> {
    await this.opts.onSnapshotCatchUpNeeded?.();
    if (this.r2.missing[remoteId]) {
      const kept = this.r2.missing[remoteId].filter((s) => (s <= covered ? (this.opts.onClearWarning?.(`missing-update:${updateKey(this.vaultId, remoteId, s)}`), false) : true));
      if (kept.length !== this.r2.missing[remoteId].length) { if (kept.length) this.r2.missing[remoteId] = kept; else delete this.r2.missing[remoteId]; await this.localStore.put('meta', META_MISSING_SEQS_KEY, { ...this.r2.missing }); }
    }
    const ck = pollerCursorMetaKey(remoteId), cur = await this.localStore.get<string>('meta', ck), covKey = updateKey(this.vaultId, remoteId, covered);
    if (cur === undefined || compareLex(cur, covKey) < 0) await this.localStore.put('meta', ck, covKey);
    const saved = readSeqMap(await this.localStore.get('meta', META_CONTIGUOUS_ACCEPTED_SEQ_KEY));
    const nextHigh = Math.max(this.r2.highest[remoteId] ?? 0, covered, saved[remoteId] ?? 0), ch = nextHigh > (this.r2.highest[remoteId] ?? 0);
    this.r2.highest[remoteId] = nextHigh; await this.recomputeContiguous([remoteId], ch);
  }
  private async quarantineBatch(key: string, deviceId: string, seq: number, reason: QuarantineEntry['reason'], isRedownload: boolean): Promise<'quarantined'> {
    if (isRedownload && reason === 'bad-signature') this.emitWarn('overwritten-update', `overwritten-update:${key}`, `Update file \`${key}\` was overwritten`, key, RESTORE_HIDDEN_FILE_HELP_PATH);
    await this.opts.quarantine?.add({ key, deviceId, seq, reason, firstSeenAt: this.clock.now() }); return 'quarantined';
  }
  private async processR2Batch(remoteId: string, key: string, seq: number, wire: Uint8Array, ctx: PollCycleContext, isRedownload: boolean): Promise<'accepted' | 'quarantined' | 'unsupported' | 'halted'> {
    let decoded: DecodedEnvelope;
    try { decoded = decodeEnvelope(wire); } catch (err) { this.verifier.reportInvalidBatch(key, `envelope decode failed: ${err instanceof Error ? err.message : String(err)}`); return this.quarantineBatch(key, remoteId, seq, 'bad-signature', isRedownload); }
    const envRes = verifyEnvelope(decoded, { expectedKind: 'batch', expectedVaultId: this.vaultId, expectedDeviceId: remoteId });
    if (envRes === 'unsupported') { this.verifier.enterReadOnly(); return 'unsupported'; }
    if (envRes !== 'ok') return this.quarantineBatch(key, remoteId, seq, 'bad-signature', isRedownload);
    const ms = this.opts.memberService!;
    if (decoded.header.seq === seq) {
      const heads = Array.isArray(decoded.header.memberHeads) ? decoded.header.memberHeads.filter((h): h is string => typeof h === 'string' && h.length > 0) : [];
      const ring = ms.getKeyRing(), ep = decoded.header.epoch;
      if (!ctx.onDemandRefreshed && ((heads.length > 0 && ms.missingHeads(heads).length > 0) || (ep !== undefined && (!ring || !ring.secrets.some((s) => s.epoch === ep))))) {
        ctx.onDemandRefreshed = true; await this.refreshMemberLogForPoll(ctx); if (ctx.halted) return 'halted';
      }
      if (heads.length > 0 && ctx.onDemandRefreshed) for (const h of ms.missingHeads(heads)) this.emitWarn('missing-member-log', `missing-member-log:${h}`, 'A member-log entry is missing from the bucket', undefined, RESTORE_HIDDEN_FILE_HELP_PATH);
    }
    const state = ms.state(); if (!state) return 'quarantined';
    const vRes = this.verifier.verify(decoded, { expectedVaultId: this.vaultId, expectedDeviceId: remoteId, expectedSeq: seq }, state, this.r2.adopted, ms.getKeyRing());
    if (vRes === 'unsupported') return 'unsupported';
    if (vRes.status === 'quarantine') return this.quarantineBatch(key, remoteId, seq, vRes.reason, isRedownload);
    await this.importBatchParts(decoded.header.parts ?? [], vRes.plaintext, remoteId, seq, ctx);
    if (decoded.header.adopts && state.activeDevices.has(remoteId)) {
      let dirty = false;
      for (const [t, c] of Object.entries(decoded.header.adopts)) if (isSafeKey(t) && isNonNegInt(c) && c > (hasOwn(this.r2.adopted, t) ? this.r2.adopted[t] : 0)) { this.r2.adopted[t] = c; dirty = true; }
      if (dirty) { ctx.adoptedCutoffsChanged = true; await this.localStore.put('meta', META_ADOPTED_CUTOFFS_KEY, { ...this.r2.adopted }); }
    }
    const highChanged = seq > (this.r2.highest[remoteId] ?? 0); if (highChanged) this.r2.highest[remoteId] = seq;
    ctx.batchesImported += 1; this.opts.onClearWarning?.(`overwritten-update:${key}`);
    if (!isRedownload) await this.recomputeContiguous([remoteId], highChanged);
    return 'accepted';
  }
  private async runRetryMissing(ctx: PollCycleContext): Promise<void> {
    const gc = this.opts.getGlobalCovered?.() ?? {};
    for (const remoteId of Object.keys(this.r2.missing).sort(compareLex)) {
      if (ctx.halted || this.verifier.isReadOnly()) break;
      const covered = gc[remoteId] ?? 0; let touched = false;
      for (const seq of [...(this.r2.missing[remoteId] ?? [])]) {
        if (ctx.halted || this.verifier.isReadOnly()) break;
        const key = updateKey(this.vaultId, remoteId, seq);
        const drop = async () => {
          const next = (this.r2.missing[remoteId] ?? []).filter((s) => s !== seq);
          if (next.length) this.r2.missing[remoteId] = next; else delete this.r2.missing[remoteId];
          await this.localStore.put('meta', META_MISSING_SEQS_KEY, { ...this.r2.missing }); this.opts.onClearWarning?.(`missing-update:${key}`); touched = true;
        };
        if (seq <= covered) { await drop(); if ((this.r2.contig[remoteId] ?? 0) < covered) await this.handleCoveredGap(remoteId, covered); continue; }
        const wire = await this.objectStore.get(key); if (wire === null) continue;
        const outcome = await this.processR2Batch(remoteId, key, seq, wire, ctx, true);
        if (outcome === 'unsupported' || outcome === 'halted') break;
        if (outcome === 'accepted' || this.opts.quarantine) await drop();
      }
      if (touched) await this.recomputeContiguous([remoteId], true);
    }
  }
  private async runRecheckQuarantine(ctx: PollCycleContext): Promise<string[]> {
    const q = this.opts.quarantine; if (!q) return [];
    const all: string[] = [];
    for (let r = 0; r < MAX_RECHECK_ROUNDS && !ctx.halted && !this.verifier.isReadOnly(); r++) {
      const touched = new Set<string>(), prevAdopted = ctx.adoptedCutoffsChanged; ctx.adoptedCutoffsChanged = false;
      all.push(...await q.recheck(async (e): Promise<QuarantineRecheckOutcome> => {
        if (ctx.halted || this.verifier.isReadOnly()) return 'still-quarantined';
        const wire = await this.objectStore.get(e.key); if (wire === null) { touched.add(e.deviceId); return 'missing'; }
        return (await this.processR2Batch(e.deviceId, e.key, e.seq, wire, ctx, true)) === 'accepted' ? (touched.add(e.deviceId), 'accepted') : 'still-quarantined';
      }));
      if (touched.size > 0) await this.recomputeContiguous(touched, true);
      if (!ctx.adoptedCutoffsChanged) { ctx.adoptedCutoffsChanged = prevAdopted; break; }
    }
    return all;
  }
  private async handleStateOrAdoptionChange(ctx: PollCycleContext): Promise<void> {
    ctx.stateChanged = false; ctx.adoptedCutoffsChanged = false;
    const ms = this.opts.memberService!, state = ms.state();
    if (!state || this.haltIfSelfRemoved(state, ctx)) return;
    if (state.activeDevices.has(this.deviceId) && this.opts.uploadHeartbeat) {
      const adopts: Record<string, number> = {};
      for (const [d, rem] of Object.entries(state.removed)) { const c = d !== this.deviceId ? (this.r2.contig[d] ?? 0) : 0; if (c > (this.effectiveCutoff(state, d) ?? rem.cutoff)) adopts[d] = c; }
      if (Object.keys(adopts).length > 0) { await this.opts.uploadHeartbeat({ adopts }); Object.assign(this.r2.adopted, adopts); await this.localStore.put('meta', META_ADOPTED_CUTOFFS_KEY, { ...this.r2.adopted }); }
    }
    await this.runRecheckQuarantine(ctx);
    const latest = !ctx.halted && !this.verifier.isReadOnly() ? ms.state() : null;
    if (latest && latest.owners.has(this.deviceId) && needsNewEpoch(latest)) { await this.opts.onNeedsNewEpoch?.(); this.r2.lastStateKey = this.computeStateKey(ms.state()); }
  }
  private handlePollError(err: unknown): void {
    const isAuth = err instanceof ObjectStoreError && err.status === 403;
    if (isAuth) { this.stop(); this.opts.onSyncHalted?.('auth-denied'); }
    const status = err instanceof ObjectStoreError ? err.status : undefined, op = err instanceof ObjectStoreError ? err.op : 'list';
    const message = err instanceof Error ? err.message : String(err), errorText = `Poll failed${status !== undefined ? ` (HTTP ${status})` : ''}: ${message}`;
    this.logger.error('Poll failed', { op, status, error: message }); this.status.update({ lastError: errorText });
    if (!isAuth || !this.opts.onSyncHalted) this.emitRateLimitedError(`poll:${status ?? op}`, errorText);
  }
  private async executeR2Poll(isForced: boolean): Promise<PollResult> {
    const ms = this.opts.memberService!, ctx: PollCycleContext = { batchesImported: 0, vaultChanged: false, changedDocIds: new Set(), onDemandRefreshed: false, stateChanged: false, adoptedCutoffsChanged: false, halted: false };
    let polledTargets: string[] = [], hadError = false;
    try {
      await this.ensureR2StateLoaded();
      const state = isForced ? await this.refreshMemberLogForPoll(ctx) : (ms.state() ?? (await ms.load()) ?? (await this.refreshMemberLogForPoll(ctx)));
      if (!isForced && state && !ctx.halted && !this.haltIfSelfRemoved(state, ctx)) { const k = this.computeStateKey(state); if (k !== this.r2.lastStateKey) { this.r2.lastStateKey = k; ctx.stateChanged = true; } }
      if (ctx.halted || !state) return { batchesImported: 0, vaultChanged: false, changedDocIds: [], discoveredDevices: [], hadError: false };
      if (state.owners.has(this.deviceId) && (isForced || this.r2.lastJoinAt === null || this.clock.now() - this.r2.lastJoinAt >= (this.opts.joinRequestsIntervalMs ?? JOIN_REQUESTS_REFRESH_INTERVAL_MS))) {
        await ms.refreshJoinRequests(); this.r2.lastJoinAt = this.clock.now();
      }
      if (isForced) await this.runRetryMissing(ctx);
      if (!ctx.halted && (ctx.stateChanged || ctx.adoptedCutoffsChanged)) await this.handleStateOrAdoptionChange(ctx);
      const polled = new Set<string>();
      for (;;) {
        const cur = ms.state(); if (!cur || ctx.halted || this.verifier.isReadOnly()) break;
        const nextTargets = this.getTargetDevices(cur).filter((id) => !polled.has(id)); if (nextTargets.length === 0) break;
        for (const remoteId of nextTargets) {
          polled.add(remoteId); if (ctx.halted || this.verifier.isReadOnly()) break;
          const ck = pollerCursorMetaKey(remoteId), cursor = await this.localStore.get<string>('meta', ck);
          if (cursor === undefined && (await this.localStore.get<number>('meta', pollerIndexedFromMetaKey(remoteId))) === undefined) await this.localStore.put('meta', pollerIndexedFromMetaKey(remoteId), 0);
          let cursorSeq = 0; if (cursor !== undefined) { try { cursorSeq = parseSeq(cursor); } catch { cursorSeq = 0; } }
          let expectedSeq = Math.max(cursorSeq, this.r2.contig[remoteId] ?? 0) + 1;
          const keys = await this.listDeviceKeys(remoteId, cursor);
          if (keys.length === 0) {
            const covered = (this.opts.getGlobalCovered?.() ?? {})[remoteId] ?? 0;
            if (expectedSeq <= covered) { await this.handleCoveredGap(remoteId, covered); expectedSeq = Math.max(expectedSeq, covered + 1); }
          }
          for (const key of keys) {
            if (ctx.halted || this.verifier.isReadOnly()) break;
            let seq: number; try { seq = parseSeq(key); } catch { await this.localStore.put('meta', ck, key); continue; }
            if (seq > expectedSeq) {
              const covered = (this.opts.getGlobalCovered?.() ?? {})[remoteId] ?? 0;
              if (expectedSeq <= covered) { await this.handleCoveredGap(remoteId, covered); expectedSeq = Math.max(expectedSeq, covered + 1); }
              const latest = ms.state(), eff = latest ? this.effectiveCutoff(latest, remoteId) : null, gapEnd = eff !== null ? Math.min(seq - 1, eff) : seq - 1;
              if (expectedSeq <= gapEnd) {
                const limit = Math.min(gapEnd, expectedSeq + MAX_GAP_TRACK - 1), existing = new Set(this.r2.missing[remoteId] ?? []); let missDirty = false;
                for (let s = expectedSeq; s <= limit; s++) {
                  if (!existing.has(s)) { existing.add(s); missDirty = true; }
                  const mKey = updateKey(this.vaultId, remoteId, s);
                  this.emitWarn('missing-update', `missing-update:${mKey}`, `Update file \`${mKey}\` is missing from the bucket`, mKey, RESTORE_HIDDEN_FILE_HELP_PATH);
                }
                if (missDirty) { this.r2.missing[remoteId] = Array.from(existing).sort((a, b) => a - b); await this.localStore.put('meta', META_MISSING_SEQS_KEY, { ...this.r2.missing }); }
                await this.recomputeContiguous([remoteId]);
              }
            }
            const wire = await this.objectStore.get(key); if (wire === null) break;
            const outcome = await this.processR2Batch(remoteId, key, seq, wire, ctx, false);
            if (outcome === 'unsupported' || outcome === 'halted') break;
            await this.localStore.put('meta', ck, key); if (outcome === 'quarantined') await this.recomputeContiguous([remoteId]); expectedSeq = seq + 1;
          }
        }
        if (!ctx.halted && (ctx.stateChanged || ctx.adoptedCutoffsChanged)) await this.handleStateOrAdoptionChange(ctx);
      }
      polledTargets = Array.from(polled).sort(compareLex);
      if (!ctx.halted) {
        this.status.update({ lastPollAt: this.clock.now(), lastError: null });
        if (ctx.vaultChanged || ctx.changedDocIds.size > 0) await this.onRemoteChanged?.({ vaultChanged: ctx.vaultChanged, docIds: Array.from(ctx.changedDocIds) });
      }
    } catch (err) { hadError = true; this.handlePollError(err); }
    return { batchesImported: ctx.batchesImported, vaultChanged: ctx.vaultChanged, changedDocIds: Array.from(ctx.changedDocIds), discoveredDevices: polledTargets, hadError };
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
    if (this.opts.memberService) {
      return this.executeR2Poll(forceDiscovery);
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
            await this.runDivergenceCheck(docId);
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
      const isAuthDenied = err instanceof ObjectStoreError && err.status === 403;
      if (isAuthDenied) { this.stop(); this.opts.onSyncHalted?.('auth-denied'); }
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
      if (!isAuthDenied || !this.opts.onSyncHalted) {
        this.emitRateLimitedError(
          `poll:${err instanceof ObjectStoreError ? err.status ?? err.op : 'error'}`,
          errorText,
        );
      }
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
