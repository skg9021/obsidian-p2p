# Utils

## Overview

Shared utility primitives and Obsidian platform adapters used across the plugin: leading-edge event batching, bounded LRU caching, contextual console logging, node metadata construction and validation, history display helpers, and `requestUrl`-backed Fetch and Smithy HTTP handlers.

## Interface

- `[greedy-batcher.ts:GreedyBatcher]` — `export class GreedyBatcher<T>`
  - `[greedy-batcher.ts:GreedyBatcher.constructor]` — `constructor(onFlush: (batch: T[]) => void, batchTimeMs: number = 300)`
  - `[greedy-batcher.ts:GreedyBatcher.push]` — `push(item: T): void`
  - `[greedy-batcher.ts:GreedyBatcher.dispose]` — `dispose(): void`
- `[history-utils.ts:getInitials]` — `export function getInitials(name: string): string`
- `[history-utils.ts:getColor]` — `export function getColor(id: string): string`
- `[history-utils.ts:formatTime]` — `export function formatTime(ts: number): string`
- `[history-utils.ts:getHistoryKey]` — `export function getHistoryKey(item: { peerId: string; lamport: number }): string`
- `[logger.ts:ILogger]` — `export interface ILogger` (`info`, `warn`, `error`, `debug`, `trace`, `fatal`, `level: string`, `withContext(context: string): ILogger`)
- `[logger.ts:logger]` — `export const logger: ILogger`
- `[logger.ts:updateLoggerSettings]` — `export function updateLoggerSettings(settings: P2PSettings)` (`P2PSettings` imported from `../settings-types`)
- `[lru-cache.ts:LruCache]` — `export class LruCache<T>`
  - `[lru-cache.ts:LruCache.constructor]` — `constructor(options: { maxSize: number; onEvict: (id: string, item: T) => void | Promise<void> })`
  - `[lru-cache.ts:LruCache.get]` — `get(id: string): T | undefined`
  - `[lru-cache.ts:LruCache.put]` — `put(id: string, item: T): void`
  - `[lru-cache.ts:LruCache.remove]` — `remove(id: string): T | undefined`
  - `[lru-cache.ts:LruCache.clear]` — `clear(): void`
  - `[lru-cache.ts:LruCache.forEach]` — `forEach(callback: (item: T, id: string) => void): void`
  - `[lru-cache.ts:LruCache.size]` — `get size(): number`
- `[node-metadata.ts:NodeMetadata]` — `export const NodeMetadata` (`INodeMetadata` imported from `../core/interfaces`)
  - `[node-metadata.ts:NodeMetadata.create]` — `create(filename: string, type: 'file' | 'folder', hash?: string): INodeMetadata`
  - `[node-metadata.ts:NodeMetadata.validate]` — `validate(meta: any): meta is INodeMetadata`
- `[obsidian-fetch.ts:obsidianFetch]` — `export const obsidianFetch: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>`
- `[obsidian-http-handler.ts:ObsidianHttpHandler]` — `export class ObsidianHttpHandler`
  - `[obsidian-http-handler.ts:ObsidianHttpHandler.constructor]` — `constructor()`
  - `[obsidian-http-handler.ts:ObsidianHttpHandler.destroy]` — `destroy(): void`
  - `[obsidian-http-handler.ts:ObsidianHttpHandler.handle]` — `async handle(request: any, options: any = {}): Promise<{ response: any }>`

## Invariants

- `[greedy-batcher.ts:GreedyBatcher.push]` — The first item pushed when no window timer is active is emitted immediately via `onFlush([item])` and starts a `batchTimeMs` (default `300`) window; subsequent items pushed during that window accumulate in `pendingBatch`.
- `[greedy-batcher.ts:GreedyBatcher.flush]` — Invokes `onFlush(pendingBatch)` only when `pendingBatch.length > 0`, then resets `pendingBatch` and `timeout`.
- `[greedy-batcher.ts:GreedyBatcher.dispose]` — Clears any pending timer and discards `pendingBatch` without invoking `onFlush`.
- `[history-utils.ts:getInitials]` — Returns `'??'` for falsy `name`; returns the uppercased first letters of the first and last non-empty tokens split on `/[\s-]+/` when at least two parts exist, otherwise `name.slice(0, 2).toUpperCase()`.
- `[history-utils.ts:getColor]` — Returns a deterministic 6-digit uppercase hex color (`#RRGGBB`) derived from the string hash masked with `0x00FFFFFF`.
- `[history-utils.ts:getHistoryKey]` — Always returns `` `${item.peerId}-${item.lamport}` ``.
- `[logger.ts:LEVELS]` — Severity levels follow numeric ordering: `fatal=60`, `error=50`, `warn=40`, `info=30`, `debug=20`, `trace=10`.
- `[logger.ts:createLogMethod]` — Filters log output against the global `logger.level` (`LEVELS[levelName] < LEVELS[logger.level]`), including for child loggers created via `withContext`.
- `[logger.ts:createLogger]` — `withContext(newContext)` joins nested contexts with `:` (`` `${context}:${newContext}` ``).
- `[logger.ts:useLocalTimestamp]` — Hardcoded `true`; timestamps are formatted with `Date.prototype.toLocaleString()`.
- `[logger.ts:updateLoggerSettings]` — Sets `logger.level` to `'warn'` when `!settings.enableDebugLogs`, otherwise `settings.debugLevel || 'info'`.
- `[lru-cache.ts:LruCache.evictIfNecessary]` — Enforces `queue.length <= options.maxSize` on `put` by evicting from the front of `queue`, invoking `options.onEvict(victimId, item)` synchronously (without awaiting Promise return values) before deleting the entry from `cache`.
- `[lru-cache.ts:LruCache.get]` — Updates recency only when the cached value is truthy.
- `[lru-cache.ts:LruCache.remove]` — Removes an entry only when its cached value is truthy and does not invoke `onEvict`.
- `[lru-cache.ts:LruCache.clear]` — Clears `cache` and `queue` without invoking `onEvict`.
- `[node-metadata.ts:NodeMetadata.create]` — Initializes both `ctime` and `mtime` to `Date.now()`.
- `[node-metadata.ts:NodeMetadata.validate]` — Requires `typeof meta?.filename === 'string'`, `meta.type === 'file' || meta.type === 'folder'`, `typeof meta.ctime === 'number'`, and `typeof meta.mtime === 'number'` (does not validate optional `hash`).
- `[obsidian-fetch.ts:obsidianFetch]` — Converts `init.body` (`string`, `ArrayBuffer`, `Uint8Array` sliced to `ArrayBuffer`, `Blob`, or `arrayBuffer()`-bearing object) and throws `Error` on unsupported body types; defaults HTTP method to `'GET'`; passes `throw: false` to `requestUrl` so 4xx/5xx responses return `Response` objects; wraps network errors as `TypeError`.
- `[obsidian-http-handler.ts:ObsidianHttpHandler.handle]` — Omits request bodies for `GET`/`HEAD`; copies `Uint8Array` and `ArrayBufferView`-like bodies into a fresh `ArrayBuffer` for IPC safety; strips `FORBIDDEN_HEADERS` (`'host'`, `'content-length'`, `'expect'`, `'transfer-encoding'`) case-insensitively and forwards `'content-type'` via `RequestUrlParam.contentType`; passes `throw: false` to `requestUrl`; lowercases response header keys; wraps the response `ArrayBuffer` in a `ReadableStream<Uint8Array>` inside an `@smithy/protocol-http` `HttpResponse`; wraps network errors as `Error`.

## Side Effects

- `[greedy-batcher.ts:GreedyBatcher.push]` — Schedules a `setTimeout` timer and invokes the `onFlush` callback (synchronously for the first item, asynchronously on timer expiry).
- `[greedy-batcher.ts:GreedyBatcher.dispose]` — Cancels any active timer via `clearTimeout`.
- `[logger.ts:createLogMethod]` — Writes formatted log lines to `console.log`, `console.warn`, or `console.error`.
- `[logger.ts:updateLoggerSettings]` — Mutates the global `logger.level` in place.
- `[lru-cache.ts:LruCache.evictIfNecessary]` — Logs evictions via `logger.debug` and invokes the caller-provided `options.onEvict` callback.
- `[obsidian-fetch.ts:obsidianFetch]` — Executes outbound HTTP network requests via Obsidian's `requestUrl` API.
- `[obsidian-http-handler.ts:ObsidianHttpHandler.handle]` — Executes outbound HTTP network requests via Obsidian's `requestUrl` API.

## Verification

- Run: `npm test`
