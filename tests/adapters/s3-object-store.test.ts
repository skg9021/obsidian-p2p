import { HttpResponse } from '@smithy/protocol-http';
import { App } from 'obsidian';
import { LocalSecureStore } from '../../src/adapters/obsidian/local-secure-store';
import { S3ObjectStore } from '../../src/adapters/storage/s3-object-store';
import { ObjectStoreError } from '../../src/core/ports';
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
      '  <Contents><Key>vault1/updates/dev1/000000000002</Key></Contents>',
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
        { key: 'vault1/updates/dev1/000000000002', size: 0, lastModified: 0 },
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
  });
});

describe('LocalSecureStore', () => {
  it('stores and retrieves keys via app.loadLocalStorage/saveLocalStorage scoped by p2p-device-key-<vaultId>', () => {
    const app = new App();
    const saveSpy = jest.spyOn(app, 'saveLocalStorage');
    const loadSpy = jest.spyOn(app, 'loadLocalStorage');

    const store = new LocalSecureStore(app);
    expect(store.get('vault-abc')).toBeNull();
    expect(loadSpy).toHaveBeenCalledWith('p2p-device-key-vault-abc');

    store.set('vault-abc', 'secret-ed25519-key');
    expect(saveSpy).toHaveBeenCalledWith('p2p-device-key-vault-abc', 'secret-ed25519-key');
    expect(store.get('vault-abc')).toBe('secret-ed25519-key');

    // Already-prefixed key is not double-prefixed
    expect(store.get('p2p-device-key-vault-abc')).toBe('secret-ed25519-key');

    // Constructor-scoped vaultId also resolves to p2p-device-key-<vaultId>
    const scopedStore = new LocalSecureStore(app, 'vault-abc');
    expect(scopedStore.get('vault-abc')).toBe('secret-ed25519-key');
    expect(scopedStore.get('')).toBe('secret-ed25519-key');
  });
});
