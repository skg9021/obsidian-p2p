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
      keys: [],
      prefixes: ['v/updates/deva/', 'v/updates/devb/'],
      truncated: false,
    });

    // Lexicographic listing + startAfter
    const tail = await store.list('v/updates/deva/', {
      startAfter: 'v/updates/deva/000000000001',
    });
    expect(tail).toEqual({
      keys: ['v/updates/deva/000000000002', 'v/updates/deva/000000000010'],
      prefixes: [],
      truncated: false,
    });

    // Pagination with max + truncated
    const page1 = await store.list('v/updates/deva/', { max: 2 });
    expect(page1).toEqual({
      keys: ['v/updates/deva/000000000001', 'v/updates/deva/000000000002'],
      prefixes: [],
      truncated: true,
    });

    const page2 = await store.list('v/updates/deva/', {
      startAfter: page1.keys[page1.keys.length - 1],
      max: 2,
    });
    expect(page2).toEqual({
      keys: ['v/updates/deva/000000000010'],
      prefixes: [],
      truncated: false,
    });
  });

  it('returns configurable bucket metadata', async () => {
    const store = new InMemoryObjectStore();
    expect(await store.getBucketMetadata()).toEqual({
      versioning: 'enabled',
      lifecycle: 'none',
    });

    store.setBucketMetadata({ versioning: 'suspended', lifecycle: 'configured' });
    expect(await store.getBucketMetadata()).toEqual({
      versioning: 'suspended',
      lifecycle: 'configured',
    });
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
    expect((await store.list('')).keys).toEqual([]);

    // ifNoneMatch still sees the object on the server side
    expect(await store.put('delayed', new Uint8Array([8]), { ifNoneMatch: true })).toBe('exists');

    now = 1499;
    expect(await store.head('delayed')).toBe(false);

    now = 1500;
    expect(await store.head('delayed')).toBe(true);
    expect(await store.get('delayed')).toEqual(new Uint8Array([7]));
    expect((await store.list('')).keys).toEqual(['delayed']);
  });

  it('duplicates and deterministically reorders list results when fault hooks are enabled', async () => {
    const store = new InMemoryObjectStore();
    const empty = new Uint8Array(0);
    for (const k of ['a', 'b', 'c', 'd', 'e']) {
      await store.put(k, empty);
    }

    store.setDuplicateListResults(true);
    const duped = await store.list('');
    expect(duped.keys).toHaveLength(10);
    expect(new Set(duped.keys)).toEqual(new Set(['a', 'b', 'c', 'd', 'e']));
    store.setDuplicateListResults(false);

    store.setReorderListResults(42);
    const run1 = (await store.list('')).keys;
    store.setReorderListResults(42);
    const run2 = (await store.list('')).keys;
    expect(run1).toEqual(run2);
    expect(new Set(run1)).toEqual(new Set(['a', 'b', 'c', 'd', 'e']));

    // Resetting to null restores lexicographic order
    store.setReorderListResults(null);
    expect((await store.list('')).keys).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('does not expose a delete method', () => {
    const store = new InMemoryObjectStore();
    expect('delete' in store).toBe(false);
  });
});
