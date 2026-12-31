import { ed25519 } from '@noble/curves/ed25519';
import { DiskBridge, DiskBridgeNotice } from '../../src/core/bridge/disk-bridge';
import { sha256Hex } from '../../src/core/sync/store-utils';
import { NoteStore } from '../../src/core/model/note-store';
import { ComputedView, ViewNotice, computeView } from '../../src/core/model/tree-view';
import { VaultModel } from '../../src/core/model/vault-model';
import { Clock, EditorPort, ObjectStoreError, Random } from '../../src/core/ports';
import {
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  decodeEnvelope,
  deriveDeviceId,
  encodeEnvelope,
  updateKey,
  verifyEnvelope,
} from '../../src/core/sync/envelope';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';
import { MemoryDisk } from '../../src/core/testing/memory-disk';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface RawUpdateBundle {
  fromDeviceId: string;
  vaultUpdates: Uint8Array[];
  noteUpdates: Array<{ docId: string; bytes: Uint8Array }>;
}

class SimClock implements Clock {
  private current = 1000;
  now(): number {
    this.current += 10;
    return this.current;
  }
  setTimeout(_fn: () => void, _ms: number): unknown {
    return 0;
  }
  clearTimeout(_handle: unknown): void {
    // no-op in synchronous sim
  }
}

class SimRandom implements Random {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  bytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
      out[i] = (this.state >>> 24) & 0xff;
    }
    return out;
  }
}

class SimEditor implements EditorPort {
  public openPaths = new Set<string>();
  public ignored = new Set<string>();

  ignoreNext(path: string): void {
    this.ignored.add(path);
  }

  isEditorOpen(path: string): boolean {
    return this.openPaths.has(path);
  }
}

/**
 * Simulated device wrapping the M1 core stack (`VaultModel`, `NoteStore`,
 * `TreeView`, `DiskBridge`) over in-memory stores for direct raw-update
 * multi-device merge testing.
 */
export class SimDevice {
  public readonly deviceId: string;
  public readonly publicKey: Uint8Array;
  public readonly mainPeer: bigint;
  public readonly vaultId: string;
  public readonly vault: VaultModel;
  public readonly noteStore: NoteStore;
  public readonly localStore: InMemoryLocalStore;
  public readonly disk: MemoryDisk;
  public readonly bridge: DiskBridge;
  public readonly fetched = new Set<string>();
  public readonly viewNotices: ViewNotice[] = [];
  public readonly bridgeNotices: DiskBridgeNotice[] = [];

  private readonly editor = new SimEditor();
  private readonly clock = new SimClock();
  private currentView: ComputedView | undefined;
  private pendingVaultUpdates: Uint8Array[] = [];
  private pendingNoteUpdates: Array<{ docId: string; bytes: Uint8Array }> = [];
  private modifiedDocsSinceFlush = new Set<string>();
  private readonly unsubVault: () => void;

  constructor(opts: { vaultId: string; deviceId: string; mainPeer: bigint; seed: number }) {
    this.vaultId = opts.vaultId;
    this.deviceId = opts.deviceId;
    this.mainPeer = opts.mainPeer;
    this.publicKey = ed25519.getPublicKey(new SimRandom(opts.seed).bytes(32));
    this.localStore = new InMemoryLocalStore();
    this.disk = new MemoryDisk(this.clock);
    this.vault = new VaultModel(this.mainPeer);

    this.unsubVault = this.vault.subscribeLocalUpdates((bytes) => {
      this.pendingVaultUpdates.push(bytes);
    });

    this.noteStore = new NoteStore({
      localStore: this.localStore,
      mainPeer: this.mainPeer,
      clock: this.clock,
      onLocalUpdate: ({ docId, bytes }) => {
        this.pendingNoteUpdates.push({ docId, bytes });
        this.modifiedDocsSinceFlush.add(docId);
      },
    });

    this.bridge = new DiskBridge({
      vaultId: this.vaultId,
      deviceId: this.deviceId,
      publicKey: this.publicKey,
      vault: this.vault,
      noteStore: this.noteStore,
      disk: this.disk,
      localStore: this.localStore,
      editor: this.editor,
      random: new SimRandom(opts.seed),
      onNotice: (n) => this.bridgeNotices.push(n),
      onFetched: (docId) => this.fetched.add(docId),
      onSoftDelete: (docId) => this.modifiedDocsSinceFlush.delete(docId),
    });

    this.currentView = computeView(this.vault, this.fetched);
  }

  get view(): ComputedView {
    return this.currentView ?? computeView(this.vault, this.fetched);
  }

  async refreshView(): Promise<ComputedView> {
    const next = computeView(this.vault, this.fetched, this.currentView);
    if (next.notices.length > 0) {
      this.viewNotices.push(...next.notices);
    }
    this.currentView = next;
    await this.bridge.applyView(next);
    return next;
  }

  async createNote(path: string, text: string): Promise<string | undefined> {
    this.editor.openPaths.add(path);
    await this.disk.write(path, encoder.encode(text));
    await this.bridge.onDiskChange(path);
    this.editor.openPaths.delete(path);
    await this.refreshView();
    return this.view.entries.get(path)?.docId;
  }

  async editNote(path: string, newText: string): Promise<void> {
    this.editor.openPaths.add(path);
    await this.disk.write(path, encoder.encode(newText));
    await this.bridge.onDiskChange(path);
    this.editor.openPaths.delete(path);
    await this.refreshView();
  }

  async appendNote(path: string, suffix: string): Promise<void> {
    const existing = await this.disk.read(path);
    const current = existing ? decoder.decode(existing) : '';
    await this.editNote(path, current + suffix);
  }

  async renameNote(oldPath: string, newPath: string): Promise<void> {
    if ((await this.disk.read(oldPath)) === null) {
      return;
    }
    await this.disk.rename(oldPath, newPath);
    await this.bridge.onDiskBatch([{ type: 'rename', oldPath, path: newPath }]);
    await this.refreshView();
  }

  async deleteNote(path: string): Promise<void> {
    if ((await this.disk.read(path)) === null) {
      return;
    }
    await this.disk.remove(path);
    await this.bridge.onDiskChange(path);
    await this.refreshView();
  }

  /**
   * Simulates an external tool modifying a file while Obsidian is closed
   * (no watcher event fired until `reopen()`).
   */
  simulateExternalEdit(path: string, text: string): void {
    this.disk.simulateExternalEdit(path, encoder.encode(text));
  }

  /**
   * Simulates an external tool renaming a file while Obsidian is closed
   * (no watcher event fired until `reopen()`).
   */
  simulateExternalRename(oldPath: string, newPath: string): void {
    this.disk.simulateExternalRename(oldPath, newPath);
  }

  /**
   * Runs `startupScan()` (e.g. Obsidian reopening after external edits) and
   * refreshes the view.
   */
  async reopen(): Promise<void> {
    await this.bridge.startupScan();
    await this.refreshView();
  }

  /**
   * Coalesces `lastEdit` updates into `vault` once per modified doc (per §2)
   * and drains all pending raw updates ready to send to peers.
   */
  flushUpdates(): RawUpdateBundle | null {
    if (
      this.pendingVaultUpdates.length === 0 &&
      this.pendingNoteUpdates.length === 0 &&
      this.modifiedDocsSinceFlush.size === 0
    ) {
      return null;
    }

    for (const docId of this.modifiedDocsSinceFlush) {
      if (this.vault.hasDocId(docId)) {
        this.vault.incrementLastEdit(docId, this.deviceId);
      }
    }
    this.modifiedDocsSinceFlush.clear();

    const bundle: RawUpdateBundle = {
      fromDeviceId: this.deviceId,
      vaultUpdates: this.pendingVaultUpdates,
      noteUpdates: this.pendingNoteUpdates,
    };
    this.pendingVaultUpdates = [];
    this.pendingNoteUpdates = [];
    return bundle;
  }

  /**
   * Imports raw updates from another device, marks received docs fetched (M1
   * full-sync simulation), recomputes view, and updates disk.
   */
  async receiveUpdates(bundle: RawUpdateBundle): Promise<void> {
    if (bundle.vaultUpdates.length > 0) {
      this.vault.importBatch(bundle.vaultUpdates);
    }

    const byDoc = new Map<string, Uint8Array[]>();
    for (const part of bundle.noteUpdates) {
      this.fetched.add(part.docId);
      const list = byDoc.get(part.docId);
      if (list) {
        list.push(part.bytes);
      } else {
        byDoc.set(part.docId, [part.bytes]);
      }
    }

    for (const [docId, updates] of byDoc.entries()) {
      await this.noteStore.importBatch(docId, updates);
    }

    // Mark any newly visible md docs as fetched for M1 merge simulation
    for (const node of this.vault.getTreeNodes()) {
      if (node.kind === 'file' && node.docId) {
        this.fetched.add(node.docId);
      }
    }

    await this.refreshView();
  }

  async readText(path: string): Promise<string | null> {
    const bytes = await this.disk.read(path);
    return bytes === null ? null : decoder.decode(bytes);
  }

  async diskContentHashes(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const path of this.view.entries.keys()) {
      const bytes = await this.disk.read(path);
      out.set(path, bytes === null ? 'MISSING' : sha256Hex(bytes));
    }
    return out;
  }

  async close(): Promise<void> {
    this.unsubVault();
    await this.noteStore.close();
  }
}

export interface EnvelopeSimDeviceOptions {
  vaultId: string;
  seed: number;
  store: InMemoryObjectStore;
  clock: Clock;
}

/**
 * M0 simulated device that writes and reads signed envelope batches through a
 * shared `InMemoryObjectStore` while maintaining its own `InMemoryLocalStore`
 * (including a fault-tolerant outbox) and `MemoryDisk`.
 */
export class EnvelopeSimDevice {
  public readonly vaultId: string;
  public readonly deviceId: string;
  public readonly publicKey: Uint8Array;
  public readonly localStore: InMemoryLocalStore;
  public readonly disk: MemoryDisk;
  public readonly rejectedKeys = new Set<string>();

  private readonly privateKey: Uint8Array;
  private readonly store: InMemoryObjectStore;
  private readonly clock: Clock;
  private readonly verifiedBatches = new Map<string, string>();
  private nextSeq = 0;

  constructor(opts: EnvelopeSimDeviceOptions) {
    this.vaultId = opts.vaultId;
    this.store = opts.store;
    this.clock = opts.clock;
    this.localStore = new InMemoryLocalStore();
    this.disk = new MemoryDisk(this.clock);

    const rng = new SimRandom(opts.seed);
    this.privateKey = rng.bytes(32);
    this.publicKey = ed25519.getPublicKey(this.privateKey);
    this.deviceId = deriveDeviceId(this.publicKey);
  }

  /**
   * Signs a new batch envelope, persists it to local outbox, records it as
   * locally verified, and attempts an immediate upload to the shared bucket.
   */
  async writeBatch(payload: Uint8Array): Promise<{ key: string; payloadHash: string }> {
    this.nextSeq += 1;
    const seq = this.nextSeq;
    const key = updateKey(this.vaultId, this.deviceId, seq);

    const wire = encodeEnvelope(
      {
        kind: 'batch',
        formatVersion: FORMAT_VERSION,
        minReaderVersion: MIN_READER_VERSION,
        pluginVersion: '0.2.0',
        loroVersion: '1.21.1',
        encryption: 'data-key',
        epoch: 1,
        vaultId: this.vaultId,
        deviceId: this.deviceId,
        publicKey: this.publicKey,
        seq,
        createdAt: this.clock.now(),
        parts: [{ docId: VAULT_DOC_ID, offset: 0, length: payload.byteLength }],
      },
      payload,
      (bytes) => ed25519.sign(bytes, this.privateKey),
    );

    const payloadHash = sha256Hex(payload);
    await this.localStore.put<Uint8Array>('outbox', key, wire);
    await this.localStore.put<Uint8Array>('notes', key, payload);
    this.verifiedBatches.set(key, payloadHash);

    await this.flushOutbox();
    return { key, payloadHash };
  }

  /**
   * Retries uploading any pending signed batches in `localStore('outbox')`.
   * Returns `true` if at least one pending batch was uploaded.
   */
  async flushOutbox(): Promise<boolean> {
    const pending = await this.localStore.entries<Uint8Array>('outbox');
    let uploaded = false;

    for (const [key, wire] of pending) {
      try {
        await this.store.put(key, wire, { ifNoneMatch: true });
        await this.localStore.delete('outbox', key);
        uploaded = true;
      } catch (err) {
        if (err instanceof ObjectStoreError) {
          // Transient injected fault: keep in outbox for retry
          continue;
        }
        throw err;
      }
    }

    return uploaded;
  }

  async pendingOutboxCount(): Promise<number> {
    const keys = await this.localStore.keys('outbox');
    return keys.length;
  }

  /**
   * Lists the vault's `updates/` prefix, downloads unseen batches, verifies
   * their Ed25519 signature and self-proving `deviceId`, and stores verified
   * payloads. Returns `true` if any new verified batch was added.
   */
  async poll(): Promise<boolean> {
    const prefix = `${this.vaultId}/updates/`;
    let listedKeys: string[];
    try {
      const res = await this.store.list(prefix);
      listedKeys = res.entries.map((e) => e.key);
    } catch (err) {
      if (err instanceof ObjectStoreError) {
        return false;
      }
      throw err;
    }

    let changed = false;
    const seenInThisPoll = new Set<string>();

    for (const key of listedKeys) {
      if (seenInThisPoll.has(key) || this.verifiedBatches.has(key) || this.rejectedKeys.has(key)) {
        continue;
      }
      seenInThisPoll.add(key);

      let wire: Uint8Array | null;
      try {
        wire = await this.store.get(key);
      } catch (err) {
        if (err instanceof ObjectStoreError) {
          continue;
        }
        throw err;
      }

      if (wire === null) {
        continue;
      }

      try {
        const decoded = decodeEnvelope(wire);
        const verdict = verifyEnvelope(decoded);
        if (verdict !== 'ok' || decoded.header.vaultId !== this.vaultId) {
          this.rejectedKeys.add(key);
          continue;
        }
        const payloadHash = sha256Hex(decoded.payload);
        await this.localStore.put<Uint8Array>('notes', key, decoded.payload);
        this.verifiedBatches.set(key, payloadHash);
        changed = true;
      } catch {
        this.rejectedKeys.add(key);
      }
    }

    return changed;
  }

  /**
   * Returns a sorted array of `[key, payloadSha256Hex]` entries for all
   * verified batches held by this device.
   */
  verifiedBatchSnapshot(): Array<[string, string]> {
    return Array.from(this.verifiedBatches.entries()).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  }
}
