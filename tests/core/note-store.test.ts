import { LoroDoc } from 'loro-crdt';
import { DiskBridge } from '../../src/core/bridge/disk-bridge';
import { genesisUpdate } from '../../src/core/model/genesis';
import { NoteLocalUpdate, NoteStore } from '../../src/core/model/note-store';
import { VaultModel } from '../../src/core/model/vault-model';
import { Clock, EditorPort, Random } from '../../src/core/ports';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { MemoryDisk } from '../../src/core/testing/memory-disk';

class FakeClock implements Clock {
  private current = 1000;
  private nextHandle = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const handle = this.nextHandle++;
    this.timers.set(handle, { at: this.current + ms, fn });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    this.current += ms;
    const due = Array.from(this.timers.entries())
      .filter(([, t]) => t.at <= this.current)
      .sort((a, b) => a[1].at - b[1].at);
    for (const [id, timer] of due) {
      if (this.timers.has(id)) {
        this.timers.delete(id);
        timer.fn();
      }
    }
  }
}

describe('NoteStore', () => {
  it('sets mainPeer, forwards local updates, debounces saves, and persists across reload', async () => {
    const localStore = new InMemoryLocalStore();
    const clock = new FakeClock();
    const localUpdates: NoteLocalUpdate[] = [];

    const store = new NoteStore({
      localStore,
      mainPeer: 777n,
      clock,
      saveDebounceMs: 2000,
      onLocalUpdate: (u) => localUpdates.push(u),
    });

    const doc = await store.get('doc-1');
    expect(doc.peerIdStr).toBe('777');

    doc.getText('text').insert(0, 'Hello');
    doc.commit();

    expect(localUpdates).toHaveLength(1);
    expect(localUpdates[0].docId).toBe('doc-1');

    // Not persisted before debounce fires
    expect(await localStore.get('notes', 'doc-1')).toBeUndefined();

    clock.advance(2000);
    // Allow microtask queue to finish persistEntry
    await Promise.resolve();
    expect(await localStore.get('notes', 'doc-1')).toBeInstanceOf(Uint8Array);

    await store.close();

    // Reload into a fresh NoteStore
    const store2 = new NoteStore({ localStore, mainPeer: 777n, clock });
    const reloaded = await store2.get('doc-1');
    expect(reloaded.getText('text').toString()).toBe('Hello');
    await store2.close();
  });

  it('evicts least-recently-used docs when exceeding maxLruNoteDocs and persists dirty evicted docs', async () => {
    const localStore = new InMemoryLocalStore();
    const clock = new FakeClock();

    const store = new NoteStore({
      localStore,
      mainPeer: 10n,
      clock,
      maxLruNoteDocs: 2,
      saveDebounceMs: 5000,
    });

    const d1 = await store.get('d1');
    d1.getText('text').insert(0, 'first');
    d1.commit();

    const d2 = await store.get('d2');
    d2.getText('text').insert(0, 'second');
    d2.commit();

    // Touch d1 so d2 becomes LRU
    await store.get('d1');

    // Loading d3 should evict d2 and persist d2 immediately
    await store.get('d3');
    expect(store.cacheSize()).toBe(2);
    expect(await localStore.get('notes', 'd2')).toBeInstanceOf(Uint8Array);

    // Reloading d2 should recover its text
    const d2Reloaded = await store.get('d2');
    expect(d2Reloaded.getText('text').toString()).toBe('second');
    await store.close();
  });

  it('does not re-emit remote importUpdate to onLocalUpdate, but applyGenesis does', async () => {
    const localStore = new InMemoryLocalStore();
    const clock = new FakeClock();
    const localUpdates: NoteLocalUpdate[] = [];

    const store = new NoteStore({
      localStore,
      mainPeer: 5n,
      clock,
      onLocalUpdate: (u) => localUpdates.push(u),
    });

    // Apply genesis -> forwarded to outbox callback
    const gen = genesisUpdate('doc-g', 'Initial');
    const doc = await store.applyGenesis('doc-g', gen.bytes);
    expect(doc.getText('text').toString()).toBe('Initial');
    expect(localUpdates).toHaveLength(1);

    // Import remote update -> NOT forwarded to onLocalUpdate
    const remote = new LoroDoc();
    remote.setPeerId(99n);
    remote.import(gen.bytes);
    remote.getText('text').insert(7, ' Remote');
    remote.commit();

    await store.importUpdate('doc-g', remote.export({ mode: 'update' }));
    expect(doc.getText('text').toString()).toBe('Initial Remote');
    expect(localUpdates).toHaveLength(1);

    // drop removes from RAM and LocalStore
    await store.flush();
    expect(await store.has('doc-g')).toBe(true);
    await store.drop('doc-g');
    expect(await store.has('doc-g')).toBe(false);
    expect(await localStore.get('notes', 'doc-g')).toBeUndefined();

    await store.close();
  });

  it('deduplicates concurrent get(docId) calls via single-flight loading', async () => {
    const localStore = new InMemoryLocalStore();
    const clock = new FakeClock();
    const localUpdates: NoteLocalUpdate[] = [];

    const store = new NoteStore({
      localStore,
      mainPeer: 88n,
      clock,
      onLocalUpdate: (u) => localUpdates.push(u),
    });

    const [docA, docB] = await Promise.all([store.get('shared-doc'), store.get('shared-doc')]);
    expect(docA).toBe(docB);
    expect(store.cacheSize()).toBe(1);

    docA.getText('text').insert(0, 'Single flight');
    docA.commit();
    expect(localUpdates).toHaveLength(1);

    await store.close();
  });

  it('records real non-zero commit timestamps on local edits while keeping genesis untimed', async () => {
    const localStore = new InMemoryLocalStore();
    const clock = new FakeClock();
    const store = new NoteStore({
      localStore,
      mainPeer: 1234n,
      clock,
    });

    const beforeSec = Math.floor(Date.now() / 1000) - 5;
    const gen = genesisUpdate('doc-ts', 'Genesis body');
    const doc = await store.applyGenesis('doc-ts', gen.bytes);

    doc.getText('text').update('Genesis body\nLocal edit');
    doc.commit();
    const afterSec = Math.ceil(Date.now() / 1000) + 5;

    const changes: Array<{ peer: string; timestamp: number }> = [];
    doc.travelChangeAncestors(doc.frontiers(), (change) => {
      changes.push({
        peer: change.peer.toString(),
        timestamp: Number(change.timestamp),
      });
      return true;
    });

    const genesisChange = changes.find((c) => c.peer === gen.peer.toString());
    const localChange = changes.find((c) => c.peer === '1234');
    expect(genesisChange).toBeDefined();
    expect(genesisChange?.timestamp).toBe(0);
    expect(localChange).toBeDefined();
    expect(localChange!.timestamp).toBeGreaterThanOrEqual(beforeSec);
    expect(localChange!.timestamp).toBeLessThanOrEqual(afterSec);

    await store.close();
  });

  it('records real non-zero commit timestamps during DiskBridge 3-way forkAt merge', async () => {
    const encoder = new TextEncoder();
    const localStore = new InMemoryLocalStore();
    const disk = new MemoryDisk();
    const clock = new FakeClock();
    const vault = new VaultModel(100n);
    const noteStore = new NoteStore({
      localStore,
      mainPeer: 100n,
      clock,
    });
    const editor: EditorPort = {
      ignoreNext: () => undefined,
      isEditorOpen: () => false,
    };
    let randCounter = 1;
    const random: Random = {
      bytes: (n: number) => {
        const out = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
          out[i] = (randCounter++ * 29) & 0xff;
        }
        return out;
      },
    };

    const bridge = new DiskBridge({
      vaultId: 'vault-ts',
      deviceId: 'dev-1',
      publicKey: new Uint8Array(32).fill(1),
      vault,
      noteStore,
      disk,
      localStore,
      editor,
      random,
    });

    // 1. Create initial file on disk -> genesis commit (timestamp === 0)
    disk.simulateExternalEdit('Notes/merge.md', encoder.encode('Line 1\nLine 2\n'));
    await bridge.startupScan();

    const fileNode = vault.getTreeNodes().find((n) => n.kind === 'file');
    expect(fileNode?.docId).toBeDefined();
    const docId = fileNode!.docId!;

    // 2. Simulate concurrent remote edit arriving after base.frontier
    const doc = await noteStore.get(docId);
    const remote = new LoroDoc();
    remote.setPeerId(999n);
    remote.setRecordTimestamp(true);
    remote.import(doc.export({ mode: 'snapshot' }));
    remote.getText('text').update('Line 1 (remote)\nLine 2\n');
    remote.commit();
    await noteStore.importUpdate(docId, remote.export({ mode: 'update' }));

    // 3. Simulate external disk edit -> triggers forkAt 3-way merge in DiskBridge.mergeMarkdownToDoc
    const beforeSec = Math.floor(Date.now() / 1000) - 5;
    disk.simulateExternalEdit('Notes/merge.md', encoder.encode('Line 1\nLine 2 (disk)\n'));
    await bridge.onDiskChange('Notes/merge.md');
    const afterSec = Math.ceil(Date.now() / 1000) + 5;

    const changes: Array<{ message: string | undefined; timestamp: number }> = [];
    doc.travelChangeAncestors(doc.frontiers(), (change) => {
      changes.push({
        message: change.message,
        timestamp: Number(change.timestamp),
      });
      return true;
    });

    const mergeChange = changes.find((c) => c.message === 'external edit');
    expect(mergeChange).toBeDefined();
    expect(mergeChange!.timestamp).toBeGreaterThanOrEqual(beforeSec);
    expect(mergeChange!.timestamp).toBeLessThanOrEqual(afterSec);

    await noteStore.close();
  });

  it('preserves timestamps across reload and records timestamps after importing legacy untimed snapshots', async () => {
    const localStore = new InMemoryLocalStore();
    const clock = new FakeClock();

    // Seed LocalStore with a legacy snapshot created with recordTimestamp disabled
    const legacy = new LoroDoc();
    legacy.setPeerId(500n);
    legacy.setRecordTimestamp(false);
    legacy.getText('text').insert(0, 'Legacy text');
    legacy.commit();
    await localStore.put('notes', 'doc-legacy', legacy.export({ mode: 'snapshot' }));

    const store1 = new NoteStore({
      localStore,
      mainPeer: 501n,
      clock,
    });
    const beforeSec = Math.floor(Date.now() / 1000) - 5;
    const doc1 = await store1.get('doc-legacy');
    doc1.getText('text').update('Legacy text\nNew timed edit');
    doc1.commit();
    const afterSec = Math.ceil(Date.now() / 1000) + 5;
    await store1.close();

    // Reload into a fresh NoteStore and verify both legacy (0) and new (real) timestamps survived
    const store2 = new NoteStore({
      localStore,
      mainPeer: 501n,
      clock,
    });
    const doc2 = await store2.get('doc-legacy');
    const changes: Array<{ peer: string; timestamp: number }> = [];
    doc2.travelChangeAncestors(doc2.frontiers(), (change) => {
      changes.push({
        peer: change.peer.toString(),
        timestamp: Number(change.timestamp),
      });
      return true;
    });

    const legacyChange = changes.find((c) => c.peer === '500');
    const newChange = changes.find((c) => c.peer === '501');
    expect(legacyChange?.timestamp).toBe(0);
    expect(newChange).toBeDefined();
    expect(newChange!.timestamp).toBeGreaterThanOrEqual(beforeSec);
    expect(newChange!.timestamp).toBeLessThanOrEqual(afterSec);

    await store2.close();
  });

  it('records real non-zero commit timestamps during DiskBridge 3-way forkAt merge with a bridge peer', async () => {
    const encoder = new TextEncoder();
    const localStore = new InMemoryLocalStore();
    const disk = new MemoryDisk();
    const clock = new FakeClock();
    const vault = new VaultModel(200n);
    const noteStore = new NoteStore({
      localStore,
      mainPeer: 200n,
      clock,
    });
    const editor: EditorPort = {
      ignoreNext: () => undefined,
      isEditorOpen: () => false,
    };
    let randCounter = 7;
    const random: Random = {
      bytes: (n: number) => {
        const out = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
          out[i] = (randCounter++ * 37) & 0xff;
        }
        return out;
      },
    };

    const bridge = new DiskBridge({
      vaultId: 'vault-bridge-ts',
      deviceId: 'dev-2',
      publicKey: new Uint8Array(32).fill(2),
      vault,
      noteStore,
      disk,
      localStore,
      editor,
      random,
    });

    // 1. Create initial file on disk -> base.frontier is at genesis
    disk.simulateExternalEdit('Notes/bridge.md', encoder.encode('Alpha\nBeta\n'));
    await bridge.startupScan();

    const docId = vault.getTreeNodes().find((n) => n.kind === 'file')!.docId!;
    const doc = await noteStore.get(docId);

    // 2. Advance doc with mainPeer (200n) without updating base.frontier -> forces pickBridgePeer branch
    doc.getText('text').update('Alpha (main)\nBeta\n');
    doc.commit();

    // 3. External disk edit triggers forkAt + pickBridgePeer
    const beforeSec = Math.floor(Date.now() / 1000) - 5;
    disk.simulateExternalEdit('Notes/bridge.md', encoder.encode('Alpha\nBeta (disk)\n'));
    await bridge.onDiskChange('Notes/bridge.md');
    const afterSec = Math.ceil(Date.now() / 1000) + 5;

    const changes: Array<{ peer: string; message: string | undefined; timestamp: number }> = [];
    doc.travelChangeAncestors(doc.frontiers(), (change) => {
      changes.push({
        peer: change.peer.toString(),
        message: change.message,
        timestamp: Number(change.timestamp),
      });
      return true;
    });

    const mergeChange = changes.find((c) => c.message === 'external edit');
    expect(mergeChange).toBeDefined();
    expect(mergeChange!.peer).not.toBe('200');
    expect(mergeChange!.timestamp).toBeGreaterThanOrEqual(beforeSec);
    expect(mergeChange!.timestamp).toBeLessThanOrEqual(afterSec);

    await noteStore.close();
  });
});
