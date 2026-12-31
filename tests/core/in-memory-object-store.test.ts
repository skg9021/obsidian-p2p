import { ObjectStoreError } from '../../src/core/ports';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';

describe('InMemoryObjectStore', () => {
  it('supports put, get, head, and defensive byte copying', async () => {
    const store = new InMemoryObjectStore();
    const payload = new Uint8Array([1, 2, 3, 4]);

    expect(await store.head('a/b')).toBe(false);
    expect(await store.get('a/b')).toBeNull();

    expect(await store.put('a/b', payload)).toBe('created');
    // Mutating caller buffer after put must not affect stored object.
    payload[0] = 99;

    expect(await store.head('a/b')).toBe(true);
    const fetched = await store.get('a/b');
    expect(fetched).toEqual(new Uint8Array([1, 2, 3, 4]));

    // Mutating returned buffer must not affect stored object.
    fetched![1] = 88;
    expect(await store.get('a/b')).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it('enforces ifNoneMatch create-only semantics and allows plain overwrites', async () => {
    const store = new InMemoryObjectStore();
    const first = new Uint8Array([10]);
    const second = new Uint8Array([20]);

    expect(await store.put('k', first, { ifNoneMatch: true })).toBe('created');
    expect(await store.put('k', second, { ifNoneMatch: true })).toBe('exists');
    expect(await store.get('k')).toEqual(first);

    // Without ifNoneMatch (e.g. mirror/ prefix), overwrite succeeds.
    expect(await store.put('k', second)).toBe('created');
    expect(await store.get('k')).toEqual(second);
  });

  it('lists keys in lexicographic order with prefix, startAfter, delimiter, and max', async () => {
    const store = new InMemoryObjectStore();
    const empty = new Uint8Array(0);

    await store.put('v/updates/devb/000000000002', empty);
    await store.put('v/updates/deva/000000000001', empty);
    await store.put('v/updates/deva/000000000002', empty);
    await store.put('v/updates/deva/000000000010', empty);
    await store.put('v/updates/devb/000000000001', empty);
    await store.put('v/vault.json', empty);

    // Prefix discovery with delimiter
    const discovered = await store.list('v/updates/', { delimiter: '/' });
    expect(discovered).toEqual({
      entries: [],
      prefixes: ['v/updates/deva/', 'v/updates/devb/'],
      truncated: false,
    });

    // Lexicographic listing + startAfter
    const tail = await store.list('v/updates/deva/', {
      startAfter: 'v/updates/deva/000000000001',
    });
    expect(tail.entries.map((e) => e.key)).toEqual([
      'v/updates/deva/000000000002',
      'v/updates/deva/000000000010',
    ]);
    expect(tail.prefixes).toEqual([]);
    expect(tail.truncated).toBe(false);

    // Pagination with max + truncated
    const page1 = await store.list('v/updates/deva/', { max: 2 });
    expect(page1.entries.map((e) => e.key)).toEqual([
      'v/updates/deva/000000000001',
      'v/updates/deva/000000000002',
    ]);
    expect(page1.prefixes).toEqual([]);
    expect(page1.truncated).toBe(true);

    const page2 = await store.list('v/updates/deva/', {
      startAfter: page1.entries[page1.entries.length - 1].key,
      max: 2,
    });
    expect(page2.entries.map((e) => e.key)).toEqual(['v/updates/deva/000000000010']);
    expect(page2.prefixes).toEqual([]);
    expect(page2.truncated).toBe(false);
  });

  it('returns configurable bucket metadata including hiddenVersionDays and ignores prefix', async () => {
    const store = new InMemoryObjectStore();
    expect(await store.getBucketMetadata()).toEqual({
      versioning: 'enabled',
      lifecycle: 'none',
      hiddenVersionDays: null,
    });
    expect(await store.getBucketMetadata('vault-1/')).toEqual({
      versioning: 'enabled',
      lifecycle: 'none',
      hiddenVersionDays: null,
    });

    const configured = new InMemoryObjectStore({
      metadata: { versioning: 'enabled', lifecycle: 'configured', hiddenVersionDays: 30 },
    });
    expect(await configured.getBucketMetadata('any/prefix/')).toEqual({
      versioning: 'enabled',
      lifecycle: 'configured',
      hiddenVersionDays: 30,
    });

    store.setBucketMetadata({
      versioning: 'suspended',
      lifecycle: 'configured',
      hiddenVersionDays: 90,
    });
    expect(await store.getBucketMetadata('ignored/')).toEqual({
      versioning: 'suspended',
      lifecycle: 'configured',
      hiddenVersionDays: 90,
    });

    store.setBucketMetadata({ hiddenVersionDays: null });
    expect((await store.getBucketMetadata()).hiddenVersionDays).toBeNull();
  });

  it('injects failNext faults per operation and recovers afterward', async () => {
    const store = new InMemoryObjectStore();
    store.failNext('put', 2, 500);

    await expect(store.put('k', new Uint8Array([1]))).rejects.toThrow(ObjectStoreError);
    try {
      await store.put('k', new Uint8Array([1]));
      fail('expected second put to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(ObjectStoreError);
      expect((err as ObjectStoreError).op).toBe('put');
      expect((err as ObjectStoreError).status).toBe(500);
    }

    // Third put succeeds
    expect(await store.put('k', new Uint8Array([1]))).toBe('created');
  });

  it('delays visibility of newly written objects using the injected clock', async () => {
    let now = 1000;
    const store = new InMemoryObjectStore({ now: () => now });
    store.delayVisibility(500);

    await store.put('delayed', new Uint8Array([7]));
    expect(await store.get('delayed')).toBeNull();
    expect(await store.head('delayed')).toBe(false);
    expect((await store.list('')).entries).toEqual([]);

    // ifNoneMatch still sees the object on the server side
    expect(await store.put('delayed', new Uint8Array([8]), { ifNoneMatch: true })).toBe('exists');

    now = 1499;
    expect(await store.head('delayed')).toBe(false);

    now = 1500;
    expect(await store.head('delayed')).toBe(true);
    expect(await store.get('delayed')).toEqual(new Uint8Array([7]));
    expect((await store.list('')).entries.map((e) => e.key)).toEqual(['delayed']);
  });

  it('duplicates and deterministically reorders list results when fault hooks are enabled', async () => {
    const store = new InMemoryObjectStore();
    const empty = new Uint8Array(0);
    for (const k of ['a', 'b', 'c', 'd', 'e']) {
      await store.put(k, empty);
    }

    store.setDuplicateListResults(true);
    const duped = await store.list('');
    expect(duped.entries).toHaveLength(10);
    expect(new Set(duped.entries.map((e) => e.key))).toEqual(
      new Set(['a', 'b', 'c', 'd', 'e']),
    );
    store.setDuplicateListResults(false);

    store.setReorderListResults(42);
    const run1 = (await store.list('')).entries.map((e) => e.key);
    store.setReorderListResults(42);
    const run2 = (await store.list('')).entries.map((e) => e.key);
    expect(run1).toEqual(run2);
    expect(new Set(run1)).toEqual(new Set(['a', 'b', 'c', 'd', 'e']));

    // Resetting to null restores lexicographic order
    store.setReorderListResults(null);
    expect((await store.list('')).entries.map((e) => e.key)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
  });

  it('populates ObjectEntry size and lastModified using injected now and transforms entries on list fault hooks', async () => {
    let now = 1000;
    const store = new InMemoryObjectStore({ now: () => now });
    await store.put('a', new Uint8Array([1, 2]));
    now = 2500;
    await store.put('b', new Uint8Array([3, 4, 5, 6]));

    const listed = await store.list('');
    expect(listed.entries).toEqual([
      { key: 'a', size: 2, lastModified: 1000 },
      { key: 'b', size: 4, lastModified: 2500 },
    ]);

    store.setDuplicateListResults(true);
    const duped = await store.list('');
    expect(duped.entries).toEqual([
      { key: 'a', size: 2, lastModified: 1000 },
      { key: 'b', size: 4, lastModified: 2500 },
      { key: 'a', size: 2, lastModified: 1000 },
      { key: 'b', size: 4, lastModified: 2500 },
    ]);
    // Duplicated entries are independent copies
    duped.entries[0].size = 999;
    expect(duped.entries[2].size).toBe(2);
    store.setDuplicateListResults(false);

    store.setReorderListResults(7);
    const reordered = await store.list('');
    expect(reordered.entries).toHaveLength(2);
    expect(new Map(reordered.entries.map((e) => [e.key, e]))).toEqual(
      new Map([
        ['a', { key: 'a', size: 2, lastModified: 1000 }],
        ['b', { key: 'b', size: 4, lastModified: 2500 }],
      ]),
    );
  });

  it('delete hides current versions on a versioned store and treats missing keys as deleted', async () => {
    let now = 1000;
    const store = new InMemoryObjectStore({ now: () => now });
    await store.put('k1', new Uint8Array([1, 2, 3]));
    now = 2000;
    await store.put('k2', new Uint8Array([4, 5]));

    expect(await store.delete([])).toEqual({ deleted: [], failed: [] });

    const res = await store.delete(['k1', 'missing', 'k1']);
    expect(res).toEqual({ deleted: ['k1', 'missing', 'k1'], failed: [] });
    expect(await store.head('k1')).toBe(false);
    expect(await store.get('k1')).toBeNull();
    expect((await store.list('')).entries).toEqual([
      { key: 'k2', size: 2, lastModified: 2000 },
    ]);

    // Hidden key allows create-only put while deleted
    now = 3000;
    expect(await store.put('k1', new Uint8Array([9]), { ifNoneMatch: true })).toBe('created');
    expect(await store.get('k1')).toEqual(new Uint8Array([9]));

    // Restoring recovers the hidden version from before delete
    store.simulateRestore('k1');
    expect(await store.get('k1')).toEqual(new Uint8Array([1, 2, 3]));
    expect((await store.list('k1')).entries).toEqual([
      { key: 'k1', size: 3, lastModified: 1000 },
    ]);
  });

  it('delete permanently removes keys without retaining hidden versions on unversioned stores', async () => {
    const store = new InMemoryObjectStore({
      metadata: { versioning: 'disabled' },
    });
    await store.put('k', new Uint8Array([7, 8]));

    expect(await store.delete(['k'])).toEqual({ deleted: ['k'], failed: [] });
    expect(await store.get('k')).toBeNull();

    store.simulateRestore('k');
    expect(await store.get('k')).toBeNull();
  });

  it('failNext("delete") returns every key in failed without removing objects', async () => {
    const store = new InMemoryObjectStore();
    await store.put('a', new Uint8Array([1]));
    await store.put('b', new Uint8Array([2]));

    store.failNext('delete');
    expect(await store.delete(['a', 'b'])).toEqual({
      deleted: [],
      failed: [
        { key: 'a', status: 503 },
        { key: 'b', status: 503 },
      ],
    });
    expect(await store.head('a')).toBe(true);
    expect(await store.head('b')).toBe(true);

    // Succeeds on next call after single fault is consumed
    expect(await store.delete(['a'])).toEqual({ deleted: ['a'], failed: [] });
    expect(await store.head('a')).toBe(false);

    // Multi-call fault with custom status, and clearing with n = 0
    store.failNext('delete', 2, 403);
    expect(await store.delete(['b'])).toEqual({
      deleted: [],
      failed: [{ key: 'b', status: 403 }],
    });
    expect(await store.delete(['b'])).toEqual({
      deleted: [],
      failed: [{ key: 'b', status: 403 }],
    });
    store.failNext('delete', 1, 500);
    store.failNext('delete', 0);
    expect(await store.delete(['b'])).toEqual({ deleted: ['b'], failed: [] });
    expect(await store.head('b')).toBe(false);
  });

  it('supports simulateHide, simulateRestore, and simulateOverwrite fault hooks', async () => {
    let now = 5000;
    const store = new InMemoryObjectStore({ now: () => now });
    const v1 = new Uint8Array([10, 11]);
    await store.put('u/1', v1);

    // Hide then ignore repeated hide on missing key
    store.simulateHide('u/1');
    store.simulateHide('u/1');
    store.simulateHide('never-existed');
    expect(await store.head('u/1')).toBe(false);
    expect(await store.get('u/1')).toBeNull();
    expect((await store.list('')).entries).toEqual([]);

    // Restore brings back original bytes and lastModified
    store.simulateRestore('u/1');
    expect(await store.get('u/1')).toEqual(v1);
    expect((await store.list('')).entries).toEqual([
      { key: 'u/1', size: 2, lastModified: 5000 },
    ]);

    // Overwrite replaces live bytes defensively and retains prior version
    now = 9000;
    const bad = new Uint8Array([99, 98, 97]);
    store.simulateOverwrite('u/1', bad);
    bad[0] = 0;
    expect(await store.get('u/1')).toEqual(new Uint8Array([99, 98, 97]));
    expect((await store.list('')).entries).toEqual([
      { key: 'u/1', size: 3, lastModified: 9000 },
    ]);

    // Hide overwritten version, then restore step-by-step back through history
    store.simulateHide('u/1');
    expect(await store.get('u/1')).toBeNull();
    store.simulateRestore('u/1');
    expect(await store.get('u/1')).toEqual(new Uint8Array([99, 98, 97]));
    store.simulateRestore('u/1');
    expect(await store.get('u/1')).toEqual(v1);
    expect((await store.list('')).entries).toEqual([
      { key: 'u/1', size: 2, lastModified: 5000 },
    ]);

    // Extra restore when history is empty is a safe no-op
    store.simulateRestore('u/1');
    store.simulateRestore('never-existed');
    expect(await store.get('u/1')).toEqual(v1);
    expect(await store.get('never-existed')).toBeNull();
  });

  it('rogue() returns an ObjectStore over the same backing map that ignores ifNoneMatch', async () => {
    const store = new InMemoryObjectStore();
    const rogue = store.rogue();

    await store.put('doc/1', new Uint8Array([1, 2]), { ifNoneMatch: true });
    expect(await store.put('doc/1', new Uint8Array([3, 4]), { ifNoneMatch: true })).toBe(
      'exists',
    );

    // Rogue client overwrites despite ifNoneMatch: true
    expect(await rogue.put('doc/1', new Uint8Array([9, 9, 9]), { ifNoneMatch: true })).toBe(
      'created',
    );
    expect(await store.get('doc/1')).toEqual(new Uint8Array([9, 9, 9]));
    expect(await rogue.get('doc/1')).toEqual(new Uint8Array([9, 9, 9]));
    expect(await rogue.head('doc/1')).toBe(true);
    expect((await rogue.list('doc/')).entries.map((e) => e.key)).toEqual(['doc/1']);
    expect(await rogue.getBucketMetadata()).toEqual(await store.getBucketMetadata());

    // Displaced version on versioned store can still be restored
    store.simulateRestore('doc/1');
    expect(await store.get('doc/1')).toEqual(new Uint8Array([1, 2]));

    // Rogue delete affects shared backing map
    expect(await rogue.delete(['doc/1'])).toEqual({ deleted: ['doc/1'], failed: [] });
    expect(await store.head('doc/1')).toBe(false);
  });

  it('plaintextScan scans raw stored bytes of live objects and reports first key and string', async () => {
    const enc = new TextEncoder();
    const store = new InMemoryObjectStore();

    // Empty store and empty needles never throw
    expect(() => store.plaintextScan(['secret'])).not.toThrow();

    await store.put('a/clean-secret-key-name', new Uint8Array([0xff, 0x00, 0xfe, 0x01]));
    await store.put(
      'b/binary-with-utf8',
      new Uint8Array([0xff, 0xfe, ...enc.encode('héllo 日本語'), 0x80]),
    );
    await store.put('c/second-hit', enc.encode('secret note text'));

    // Keys themselves are not scanned, and empty needles are ignored
    expect(() => store.plaintextScan([])).not.toThrow();
    expect(() => store.plaintextScan(['', 'clean-secret-key-name', 'absent'])).not.toThrow();

    // Finds UTF-8 string embedded in raw binary bytes and names key + string
    expect(() => store.plaintextScan(['missing', '日本語', 'héllo'])).toThrow(
      /b\/binary-with-utf8.*日本語/,
    );

    // Deterministic first key (lexicographic) and first matching needle
    expect(() => store.plaintextScan(['secret', 'héllo'])).toThrow(
      /b\/binary-with-utf8.*héllo/,
    );

    // Hidden objects are not scanned while hidden, and are scanned again once restored
    store.simulateHide('b/binary-with-utf8');
    expect(() => store.plaintextScan(['héllo'])).not.toThrow();
    expect(() => store.plaintextScan(['secret'])).toThrow(/c\/second-hit.*secret/);

    await store.delete(['c/second-hit']);
    expect(() => store.plaintextScan(['secret', 'héllo'])).not.toThrow();

    store.simulateRestore('b/binary-with-utf8');
    expect(() => store.plaintextScan(['héllo'])).toThrow(/b\/binary-with-utf8.*héllo/);
  });
});
