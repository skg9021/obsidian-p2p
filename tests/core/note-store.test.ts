import { LoroDoc } from 'loro-crdt';
import { genesisUpdate } from '../../src/core/model/genesis';
import { NoteLocalUpdate, NoteStore } from '../../src/core/model/note-store';
import { Clock } from '../../src/core/ports';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';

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
});
