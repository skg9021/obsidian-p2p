import { HttpResponse } from '@smithy/protocol-http';
import { App } from 'obsidian';
import { LocalSecureStore } from '../../src/adapters/obsidian/local-secure-store';
import { S3ObjectStore } from '../../src/adapters/storage/s3-object-store';
import { ObjectStoreError } from '../../src/core/ports';
import { computeBucketWarnings, createSyncCore } from '../../src/core/sync-core';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import type { ObsidianHttpHandler } from '../../src/utils/obsidian-http-handler';

interface CapturedHttpRequest {
  protocol: string;
  hostname: string;
  port?: number;
  method: string;
  path: string;
  query?: Record<string, string | string[] | null>;
  headers: Record<string, string>;
  body?: unknown;
}

function makeStreamBody(data: string | Uint8Array): ReadableStream<Uint8Array> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
}

function makeHttpResponse(
  statusCode: number,
  body: string | Uint8Array = '',
  headers: Record<string, string> = {},
): { response: HttpResponse } {
  return {
    response: new HttpResponse({
      statusCode,
      headers,
      body: makeStreamBody(body),
    }),
  };
}

function createMockHandler() {
  const handle = jest.fn(async (_request: CapturedHttpRequest) => makeHttpResponse(200));
  const destroy = jest.fn();
  const handler = { handle, destroy } as unknown as ObsidianHttpHandler;
  const getRequests = (): CapturedHttpRequest[] => handle.mock.calls.map((call) => call[0]);
  return { handler, handle, getRequests };
}

function createStore(handler: ObsidianHttpHandler): S3ObjectStore {
  return new S3ObjectStore({
    endpoint: 'https://s3.example.com',
    region: 'us-west-004',
    bucket: 'my-bucket',
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
    requestHandler: handler,
  });
}

function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v;
    }
  }
  return undefined;
}

describe('S3ObjectStore', () => {
  it('writes no .probe objects on construction', () => {
    const { handler, getRequests } = createMockHandler();
    const store = createStore(handler);

    expect(typeof store.delete).toBe('function');
    expect(getRequests()).toHaveLength(0);
    store.destroy();
  });

  it('uses forcePathStyle and sends PutObject without If-None-Match by default', async () => {
    const { handler, handle, getRequests } = createMockHandler();
    handle.mockResolvedValueOnce(makeHttpResponse(200, '', { etag: '"abc"' }));
    const store = createStore(handler);

    const payload = new Uint8Array([1, 2, 3, 4]);
    const result = await store.put('vault1/mirror/note.md', payload);

    const requests = getRequests();
    expect(result).toBe('created');
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('PUT');
    expect(requests[0].hostname).toBe('s3.example.com');
    expect(requests[0].path).toBe('/my-bucket/vault1/mirror/note.md');
    expect(getHeaderCaseInsensitive(requests[0].headers, 'if-none-match')).toBeUndefined();
    expect(
      getHeaderCaseInsensitive(requests[0].headers, 'x-amz-sdk-checksum-algorithm'),
    ).toBeUndefined();
    expect(getHeaderCaseInsensitive(requests[0].headers, 'x-amz-checksum-crc32')).toBeUndefined();
    store.destroy();
  });

  it('sends If-None-Match: * on create-only put and returns exists on 412', async () => {
    const { handler, handle, getRequests } = createMockHandler();
    handle.mockResolvedValueOnce(makeHttpResponse(200, '', { etag: '"abc"' }));
    handle.mockResolvedValueOnce(
      makeHttpResponse(
        412,
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>',
        { 'content-type': 'application/xml' },
      ),
    );
    const store = createStore(handler);

    const first = await store.put('vault1/updates/dev1/000000000001', new Uint8Array([9]), {
      ifNoneMatch: true,
    });
    expect(first).toBe('created');
    expect(getHeaderCaseInsensitive(getRequests()[0].headers, 'if-none-match')).toBe('*');

    const second = await store.put('vault1/updates/dev1/000000000001', new Uint8Array([9]), {
      ifNoneMatch: true,
    });
    expect(second).toBe('exists');
    expect(getHeaderCaseInsensitive(getRequests()[1].headers, 'if-none-match')).toBe('*');
    store.destroy();
  });

  it('maps HTTP and network errors on put to ObjectStoreError', async () => {
    const { handler, handle } = createMockHandler();
    handle.mockResolvedValueOnce(
      makeHttpResponse(
        501,
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NotImplemented</Code><Message>If-None-Match not supported</Message></Error>',
        { 'content-type': 'application/xml' },
      ),
    );
    const store = createStore(handler);

    await expect(
      store.put('vault1/updates/dev1/000000000001', new Uint8Array([1]), {
        ifNoneMatch: true,
      }),
    ).rejects.toMatchObject({
      name: 'ObjectStoreError',
      op: 'put',
      status: 501,
    });

    handle.mockRejectedValueOnce(new Error('requestUrl network error: offline'));
    let caught: unknown;
    try {
      await store.put('vault1/updates/dev1/000000000002', new Uint8Array([2]));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ObjectStoreError);
    expect((caught as ObjectStoreError).op).toBe('put');
    expect((caught as ObjectStoreError).status).toBeUndefined();
    expect((caught as ObjectStoreError).message).toContain('offline');
    store.destroy();
  });

  it('get returns bytes on 200, null on 404, and throws ObjectStoreError on other failures', async () => {
    const { handler, handle, getRequests } = createMockHandler();
    const expected = new Uint8Array([10, 20, 30, 40]);
    handle.mockResolvedValueOnce(makeHttpResponse(200, expected));
    handle.mockResolvedValueOnce(
      makeHttpResponse(
        404,
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>',
        { 'content-type': 'application/xml' },
      ),
    );
    const store = createStore(handler);

    const bytes = await store.get('vault1/vault.json');
    expect(bytes).toEqual(expected);
    expect(getRequests()[0].method).toBe('GET');
    expect(getRequests()[0].path).toBe('/my-bucket/vault1/vault.json');

    const missing = await store.get('vault1/missing.json');
    expect(missing).toBeNull();

    handle.mockImplementation(async () =>
      makeHttpResponse(
        503,
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>SlowDown</Code><Message>Busy</Message></Error>',
        { 'content-type': 'application/xml' },
      ),
    );
    await expect(store.get('vault1/error.json')).rejects.toMatchObject({
      name: 'ObjectStoreError',
      op: 'get',
      status: 503,
    });
    store.destroy();
  });

  it('list sends Prefix, StartAfter, Delimiter, and MaxKeys and parses response', async () => {
    const { handler, handle, getRequests } = createMockHandler();
    const listXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
      '  <Name>my-bucket</Name>',
      '  <Prefix>vault1/updates/</Prefix>',
      '  <IsTruncated>true</IsTruncated>',
      '  <Contents><Key>vault1/updates/dev1/000000000002</Key><Size>1234</Size><LastModified>2026-01-02T03:04:05.000Z</LastModified></Contents>',
      '  <Contents><Key>vault1/updates/dev1/000000000003</Key></Contents>',
      '  <CommonPrefixes><Prefix>vault1/updates/dev2/</Prefix></CommonPrefixes>',
      '</ListBucketResult>',
    ].join('');
    handle.mockResolvedValueOnce(
      makeHttpResponse(200, listXml, { 'content-type': 'application/xml' }),
    );
    const store = createStore(handler);

    const result = await store.list('vault1/updates/', {
      startAfter: 'vault1/updates/dev1/000000000001',
      delimiter: '/',
      max: 50,
    });

    expect(result).toEqual({
      entries: [
        {
          key: 'vault1/updates/dev1/000000000002',
          size: 1234,
          lastModified: Date.parse('2026-01-02T03:04:05.000Z'),
        },
        { key: 'vault1/updates/dev1/000000000003', size: 0, lastModified: 0 },
      ],
      prefixes: ['vault1/updates/dev2/'],
      truncated: true,
    });

    const requests = getRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('GET');
    expect(requests[0].hostname).toBe('s3.example.com');
    expect(requests[0].path).toBe('/my-bucket/');
    expect(requests[0].query).toMatchObject({
      'list-type': '2',
      prefix: 'vault1/updates/',
      'start-after': 'vault1/updates/dev1/000000000001',
      delimiter: '/',
      'max-keys': '50',
    });

    handle.mockResolvedValueOnce(
      makeHttpResponse(
        403,
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Denied</Message></Error>',
        { 'content-type': 'application/xml' },
      ),
    );
    await expect(store.list('vault1/')).rejects.toMatchObject({
      name: 'ObjectStoreError',
      op: 'list',
      status: 403,
    });
    store.destroy();
  });

  it('head returns true on 200, false on 404, and throws ObjectStoreError on other errors', async () => {
    const { handler, handle, getRequests } = createMockHandler();
    handle.mockResolvedValueOnce(makeHttpResponse(200));
    handle.mockResolvedValueOnce(makeHttpResponse(404));
    const store = createStore(handler);

    expect(await store.head('vault1/blobs/abc')).toBe(true);
    expect(getRequests()[0].method).toBe('HEAD');
    expect(getRequests()[0].path).toBe('/my-bucket/vault1/blobs/abc');

    expect(await store.head('vault1/blobs/missing')).toBe(false);

    handle.mockImplementation(async () => makeHttpResponse(500));
    await expect(store.head('vault1/blobs/boom')).rejects.toMatchObject({
      name: 'ObjectStoreError',
      op: 'head',
      status: 500,
    });
    store.destroy();
  });

  it('head falls back to ListObjectsV2(Prefix, MaxKeys=1) on Android Stream closed error and caches fallback', async () => {
    const { handler, handle, getRequests } = createMockHandler();
    handle.mockImplementation(async (req: CapturedHttpRequest) => {
      if (req.method === 'HEAD') {
        throw new Error('requestUrl network error: Request Failed. IOException Stream closed');
      }
      if (req.method === 'GET' && req.query?.['list-type'] === '2') {
        const prefix = String(req.query.prefix ?? '');
        if (prefix === 'vault1/blobs/exists') {
          return makeHttpResponse(
            200,
            '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Contents><Key>vault1/blobs/exists</Key></Contents></ListBucketResult>',
            { 'content-type': 'application/xml' },
          );
        }
        if (prefix === 'vault1/blobs/prefix-only') {
          return makeHttpResponse(
            200,
            '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Contents><Key>vault1/blobs/prefix-only-longer</Key></Contents></ListBucketResult>',
            { 'content-type': 'application/xml' },
          );
        }
        return makeHttpResponse(
          200,
          '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult></ListBucketResult>',
          { 'content-type': 'application/xml' },
        );
      }
      return makeHttpResponse(400);
    });
    const store = createStore(handler);

    // First call hits HEAD -> Stream closed -> falls back to ListObjectsV2 -> false
    expect(await store.head('vault1/blobs/missing')).toBe(false);
    // Subsequent calls go straight to ListObjectsV2 without retrying HEAD
    expect(await store.head('vault1/blobs/exists')).toBe(true);
    expect(await store.head('vault1/blobs/prefix-only')).toBe(false);

    const requests = getRequests();
    const headRequests = requests.filter((r) => r.method === 'HEAD');
    const listRequests = requests.filter((r) => r.method === 'GET');
    expect(headRequests.length).toBeGreaterThanOrEqual(1);
    expect(listRequests).toHaveLength(3);
    expect(listRequests[0].query).toMatchObject({
      'list-type': '2',
      prefix: 'vault1/blobs/missing',
      'max-keys': '1',
    });
    // Verify HEAD was not called after the first fallback switched to list
    expect(requests[requests.length - 1].method).toBe('GET');
    expect(requests[requests.length - 2].method).toBe('GET');
    store.destroy();
  });

  it('head still throws ObjectStoreError on non-Stream-closed network errors (e.g. offline)', async () => {
    const { handler, handle } = createMockHandler();
    handle.mockRejectedValue(
      new Error('requestUrl network error: Request Failed. UnknownHostException Unable to resolve host'),
    );
    const store = createStore(handler);

    await expect(store.head('vault1/blobs/offline')).rejects.toMatchObject({
      name: 'ObjectStoreError',
      op: 'head',
      status: undefined,
    });
    store.destroy();
  });

  describe('getBucketMetadata', () => {
    it('returns enabled versioning and configured lifecycle when present', async () => {
      const { handler, handle } = createMockHandler();
      handle.mockImplementation(async (req: CapturedHttpRequest) => {
        if (req.query && 'versioning' in req.query) {
          return makeHttpResponse(
            200,
            '<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
            { 'content-type': 'application/xml' },
          );
        }
        if (req.query && 'lifecycle' in req.query) {
          return makeHttpResponse(
            200,
            '<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration><Rule><ID>r1</ID><Status>Enabled</Status></Rule></LifecycleConfiguration>',
            { 'content-type': 'application/xml' },
          );
        }
        return makeHttpResponse(400);
      });
      const store = createStore(handler);

      expect(await store.getBucketMetadata()).toEqual({
        versioning: 'enabled',
        lifecycle: 'configured',
        hiddenVersionDays: null,
      });
      store.destroy();
    });

    it('returns suspended versioning and none lifecycle on 404 NoSuchLifecycleConfiguration', async () => {
      const { handler, handle } = createMockHandler();
      handle.mockImplementation(async (req: CapturedHttpRequest) => {
        if (req.query && 'versioning' in req.query) {
          return makeHttpResponse(
            200,
            '<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration><Status>Suspended</Status></VersioningConfiguration>',
            { 'content-type': 'application/xml' },
          );
        }
        if (req.query && 'lifecycle' in req.query) {
          return makeHttpResponse(
            404,
            '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchLifecycleConfiguration</Code><Message>The lifecycle configuration does not exist</Message></Error>',
            { 'content-type': 'application/xml' },
          );
        }
        return makeHttpResponse(400);
      });
      const store = createStore(handler);

      expect(await store.getBucketMetadata()).toEqual({
        versioning: 'suspended',
        lifecycle: 'none',
        hiddenVersionDays: null,
      });
      store.destroy();
    });

    it('returns disabled versioning when VersioningConfiguration has no Status', async () => {
      const { handler, handle } = createMockHandler();
      handle.mockImplementation(async (req: CapturedHttpRequest) => {
        if (req.query && 'versioning' in req.query) {
          return makeHttpResponse(
            200,
            '<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration/>',
            { 'content-type': 'application/xml' },
          );
        }
        if (req.query && 'lifecycle' in req.query) {
          return makeHttpResponse(
            200,
            '<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration/>',
            { 'content-type': 'application/xml' },
          );
        }
        return makeHttpResponse(400);
      });
      const store = createStore(handler);

      expect(await store.getBucketMetadata()).toEqual({
        versioning: 'disabled',
        lifecycle: 'none',
        hiddenVersionDays: null,
      });
      store.destroy();
    });

    it('returns unknown on permission or network failures without throwing', async () => {
      const { handler, handle } = createMockHandler();
      handle.mockImplementation(async (req: CapturedHttpRequest) => {
        if (req.query && 'versioning' in req.query) {
          return makeHttpResponse(
            403,
            '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>',
            { 'content-type': 'application/xml' },
          );
        }
        throw new Error('requestUrl network error: timeout');
      });
      const store = createStore(handler);

      expect(await store.getBucketMetadata()).toEqual({
        versioning: 'unknown',
        lifecycle: 'unknown',
        hiddenVersionDays: null,
      });
      store.destroy();
    });

    const mockEnabledVersioningAndLifecycle = (lifecycleXml: string) => {
      const { handler, handle } = createMockHandler();
      handle.mockImplementation(async (req: CapturedHttpRequest) => {
        const xml =
          req.query && 'versioning' in req.query
            ? '<?xml version="1.0" encoding="UTF-8"?><VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>'
            : lifecycleXml;
        return makeHttpResponse(200, xml, { 'content-type': 'application/xml' });
      });
      return createStore(handler);
    };

    it('reports lifecycle none when only disabled or non-matching prefix rules exist', async () => {
      const disabledStore = mockEnabledVersioningAndLifecycle(
        '<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration><Rule><ID>d1</ID><Status>Disabled</Status><Filter/><NoncurrentVersionExpiration><NoncurrentDays>14</NoncurrentDays></NoncurrentVersionExpiration></Rule></LifecycleConfiguration>',
      );
      expect(await disabledStore.getBucketMetadata('vault1/')).toEqual({
        versioning: 'enabled',
        lifecycle: 'none',
        hiddenVersionDays: null,
      });
      disabledStore.destroy();

      const otherPrefixStore = mockEnabledVersioningAndLifecycle(
        '<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration><Rule><ID>o1</ID><Status>Enabled</Status><Filter><Prefix>other/</Prefix></Filter><NoncurrentVersionExpiration><NoncurrentDays>30</NoncurrentDays></NoncurrentVersionExpiration></Rule></LifecycleConfiguration>',
      );
      expect(await otherPrefixStore.getBucketMetadata('vault1/')).toEqual({
        versioning: 'enabled',
        lifecycle: 'none',
        hiddenVersionDays: null,
      });
      expect(await otherPrefixStore.getBucketMetadata()).toEqual({
        versioning: 'enabled',
        lifecycle: 'none',
        hiddenVersionDays: null,
      });
      otherPrefixStore.destroy();
    });

    it('filters enabled lifecycle rules by prefix and computes minimum hiddenVersionDays', async () => {
      const store = mockEnabledVersioningAndLifecycle(
        [
          '<?xml version="1.0" encoding="UTF-8"?><LifecycleConfiguration>',
          '<Rule><ID>disabled-short</ID><Status>Disabled</Status><Filter/><NoncurrentVersionExpiration><NoncurrentDays>7</NoncurrentDays></NoncurrentVersionExpiration></Rule>',
          '<Rule><ID>other-vault</ID><Status>Enabled</Status><Filter><Prefix>other/</Prefix></Filter><NoncurrentVersionExpiration><NoncurrentDays>10</NoncurrentDays></NoncurrentVersionExpiration></Rule>',
          '<Rule><ID>sub-prefix</ID><Status>Enabled</Status><Filter><Prefix>vault1/updates/</Prefix></Filter><NoncurrentVersionExpiration><NoncurrentDays>5</NoncurrentDays></NoncurrentVersionExpiration></Rule>',
          '<Rule><ID>bucket-wide</ID><Status>Enabled</Status><Filter/><NoncurrentVersionExpiration><NoncurrentDays>60</NoncurrentDays></NoncurrentVersionExpiration></Rule>',
          '<Rule><ID>vault-scoped</ID><Status>Enabled</Status><Filter><And><Prefix>vault1/</Prefix></And></Filter><NoncurrentVersionExpiration><NoncurrentDays>30</NoncurrentDays></NoncurrentVersionExpiration></Rule>',
          '<Rule><ID>legacy-prefix</ID><Status>Enabled</Status><Prefix>vault</Prefix><NoncurrentVersionExpiration><NoncurrentDays>45</NoncurrentDays></NoncurrentVersionExpiration></Rule>',
          '</LifecycleConfiguration>',
        ].join(''),
      );

      expect(await store.getBucketMetadata('vault1/')).toEqual({
        versioning: 'enabled',
        lifecycle: 'configured',
        hiddenVersionDays: 30,
      });
      expect(await store.getBucketMetadata('other/')).toEqual({
        versioning: 'enabled',
        lifecycle: 'configured',
        hiddenVersionDays: 10,
      });
      expect(await store.getBucketMetadata()).toEqual({
        versioning: 'enabled',
        lifecycle: 'configured',
        hiddenVersionDays: 60,
      });
      store.destroy();
    });
  });

  describe('delete', () => {
    it('chunks DeleteObjects by 1,000 keys and skips HTTP on empty input', async () => {
      const { handler, handle, getRequests } = createMockHandler();
      const chunkCounts: number[] = [];
      handle.mockImplementation(async (req: CapturedHttpRequest) => {
        const body = typeof req.body === 'string' ? req.body : '';
        const keys = Array.from(body.matchAll(/<Key>([^<]+)<\/Key>/g), (m) => m[1]);
        chunkCounts.push(keys.length);
        const xml =
          '<?xml version="1.0" encoding="UTF-8"?><DeleteResult>' +
          keys.map((k) => `<Deleted><Key>${k}</Key></Deleted>`).join('') +
          '</DeleteResult>';
        return makeHttpResponse(200, xml, { 'content-type': 'application/xml' });
      });
      const store = createStore(handler);

      expect(await store.delete([])).toEqual({ deleted: [], failed: [] });
      expect(getRequests()).toHaveLength(0);

      const allKeys = Array.from({ length: 2050 }, (_, i) => `v1/updates/d1/${i}`);
      const res = await store.delete(allKeys);
      expect(chunkCounts).toEqual([1000, 1000, 50]);
      expect(getRequests().every((r) => r.method === 'POST' && r.query && 'delete' in r.query)).toBe(
        true,
      );
      expect(res.deleted).toHaveLength(2050);
      expect(res.failed).toEqual([]);
      store.destroy();
    });

    it('maps partial XML errors and chunk-level HTTP/network errors into failed', async () => {
      const { handler, handle } = createMockHandler();
      handle.mockResolvedValueOnce(
        makeHttpResponse(
          200,
          '<?xml version="1.0" encoding="UTF-8"?><DeleteResult><Deleted><Key>k-ok</Key></Deleted><Error><Key>k-denied</Key><Code>AccessDenied</Code></Error><Error><Key>k-err</Key><Code>InternalError</Code></Error><Error><Key>k-misc</Key><Code>CustomCode</Code></Error></DeleteResult>',
          { 'content-type': 'application/xml' },
        ),
      );
      const store = createStore(handler);
      expect(await store.delete(['k-ok', 'k-denied', 'k-err', 'k-misc'])).toEqual({
        deleted: ['k-ok'],
        failed: [
          { key: 'k-denied', status: 403 },
          { key: 'k-err', status: 500 },
          { key: 'k-misc' },
        ],
      });

      handle.mockResolvedValueOnce(
        makeHttpResponse(
          403,
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code></Error>',
          { 'content-type': 'application/xml' },
        ),
      );
      expect(await store.delete(['a', 'b'])).toEqual({
        deleted: [],
        failed: [
          { key: 'a', status: 403 },
          { key: 'b', status: 403 },
        ],
      });

      handle.mockRejectedValueOnce(new Error('offline'));
      expect(await store.delete(['c'])).toEqual({ deleted: [], failed: [{ key: 'c' }] });
      store.destroy();
    });
  });
});

describe('LocalSecureStore', () => {
  it('scopes keys under p2p-<key>-<vaultId>, isolates vaults, and supports delete', () => {
    const app = new App();
    const saveSpy = jest.spyOn(app, 'saveLocalStorage');
    const loadSpy = jest.spyOn(app, 'loadLocalStorage');

    const store = new LocalSecureStore(app, 'vault-abc');
    expect(store.get('device-key')).toBeNull();
    expect(loadSpy).toHaveBeenCalledWith('p2p-device-key-vault-abc');

    store.set('device-key', 'secret-ed25519-key');
    store.set('bucket-credential', '{"accessKeyId":"a"}');
    expect(saveSpy).toHaveBeenCalledWith('p2p-device-key-vault-abc', 'secret-ed25519-key');
    expect(saveSpy).toHaveBeenCalledWith('p2p-bucket-credential-vault-abc', '{"accessKeyId":"a"}');
    expect(store.get('device-key')).toBe('secret-ed25519-key');
    expect(new LocalSecureStore(app, 'vault-xyz').get('device-key')).toBeNull();

    store.delete('device-key');
    expect(saveSpy).toHaveBeenCalledWith('p2p-device-key-vault-abc', null);
    expect(store.get('device-key')).toBeNull();
  });
});

describe('checkBucket warnings', () => {
  it('computes warnings for versioning and hiddenVersionDays and passes <vaultId>/', async () => {
    expect(
      computeBucketWarnings({ versioning: 'enabled', lifecycle: 'configured', hiddenVersionDays: 30 }),
    ).toEqual([]);
    expect(
      computeBucketWarnings({ versioning: 'enabled', lifecycle: 'configured', hiddenVersionDays: 14 }),
    ).toHaveLength(1);
    expect(
      computeBucketWarnings({ versioning: 'enabled', lifecycle: 'none', hiddenVersionDays: null }),
    ).toEqual([expect.stringContaining('deleted files will never free space')]);
    expect(
      computeBucketWarnings({ versioning: 'disabled', lifecycle: 'configured', hiddenVersionDays: 60 }),
    ).toEqual([expect.stringContaining('overwritten or hidden files cannot be restored')]);

    const getBucketMetadata = jest.fn(async () => ({
      versioning: 'disabled' as const,
      lifecycle: 'none' as const,
      hiddenVersionDays: null,
    }));
    const noop = async () => undefined;
    const core = createSyncCore({
      vaultId: 'vault1',
      ports: {
        objectStore: {
          put: async () => 'created',
          get: async () => null,
          list: async () => ({ entries: [], prefixes: [], truncated: false }),
          head: async () => false,
          delete: async () => ({ deleted: [], failed: [] }),
          getBucketMetadata,
        },
        localStore: new InMemoryLocalStore(),
        disk: { read: async () => null, write: noop, remove: noop, rename: noop, mkdir: noop, stat: async () => null, list: async () => [] },
        secureStore: { get: () => null, set: () => {}, delete: () => {} },
        platform: { isOnline: () => true, isWifiOrDesktop: () => true },
        editor: { ignoreNext: () => {}, isEditorOpen: () => false },
        clock: { now: () => 0, setTimeout: () => 0, clearTimeout: () => {} },
        random: { bytes: (n) => new Uint8Array(n).fill(1) },
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      },
    });
    const res = await core.checkBucket();
    expect(getBucketMetadata).toHaveBeenCalledWith('vault1/');
    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([
      expect.stringContaining('overwritten or hidden files cannot be restored'),
      expect.stringContaining('deleted files will never free space'),
    ]);
  });
});
