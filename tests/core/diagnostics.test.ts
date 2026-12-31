import { Clock } from '../../src/core/ports';
import {
  BackupStatus,
  BackupStatusObservable,
  DEFAULT_FLUSH_INTERVAL_MS,
  ExportedDiagnostics,
  LOG_BUFFER_STORE_KEY,
  LogBuffer,
  LogEntry,
  MAX_LOG_ENTRIES,
  REDACTED_KEYS,
  redactHash8,
} from '../../src/core/sync/diagnostics';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';

class FakeClock implements Clock {
  public current = 1_700_000_000_000;
  private nextId = 1;
  private readonly timers = new Map<number, { fireAt: number; fn: () => void }>();

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { fireAt: this.current + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    const target = this.current + ms;
    while (true) {
      let nextDueId: number | null = null;
      let nextDueTime = Infinity;
      for (const [id, timer] of this.timers.entries()) {
        if (timer.fireAt <= target && timer.fireAt < nextDueTime) {
          nextDueTime = timer.fireAt;
          nextDueId = id;
        }
      }
      if (nextDueId === null) {
        break;
      }
      const timer = this.timers.get(nextDueId)!;
      this.timers.delete(nextDueId);
      this.current = timer.fireAt;
      timer.fn();
    }
    this.current = target;
  }
}

describe('LogBuffer', () => {
  it('caps in-memory entries at 5,000 by default and evicts oldest first', () => {
    const clock = new FakeClock();
    const buf = new LogBuffer({ clock });
    expect(buf.maxEntries).toBe(MAX_LOG_ENTRIES);

    for (let i = 0; i < 5_050; i++) {
      clock.current += 1;
      buf.append({ level: 'info', msg: `entry-${i}` });
    }

    expect(buf.size).toBe(5_000);
    const entries = buf.entries();
    expect(entries).toHaveLength(5_000);
    expect(entries[0].msg).toBe('entry-50');
    expect(entries[entries.length - 1].msg).toBe('entry-5049');
  });

  it('recursively redacts path, name, and text fields to 8-hex sha256 prefixes', () => {
    const clock = new FakeClock();
    const buf = new LogBuffer({ clock });

    buf.append({
      level: 'info',
      msg: 'synced note',
      data: {
        path: 'Daily/2026-12-20.md',
        name: '2026-12-20.md',
        text: 'Super secret journal entry',
        count: 3,
        nested: {
          path: 'Private/plan.md',
          items: [
            { name: 'attachment.png', size: 1024 },
            { text: 'inline snippet', ok: true },
          ],
        },
        nullablePath: null,
        pathNull: { path: null },
      },
    });

    const redacted = JSON.parse(
      buf.export(true, { name: 'My Vault', deviceId: 'dev123' }),
    ) as ExportedDiagnostics;

    expect(redacted.redacted).toBe(true);
    expect(redacted.entryCount).toBe(1);
    expect(redacted.metadata).toEqual({
      name: redactHash8('My Vault'),
      deviceId: 'dev123',
    });

    const data = redacted.entries[0].data!;
    expect(data.path).toBe(redactHash8('Daily/2026-12-20.md'));
    expect(data.path).toMatch(/^[0-9a-f]{8}$/);
    expect(data.name).toBe(redactHash8('2026-12-20.md'));
    expect(data.text).toBe(redactHash8('Super secret journal entry'));
    expect(data.count).toBe(3);

    const nested = data.nested as { path: string; items: Array<Record<string, unknown>> };
    expect(nested.path).toBe(redactHash8('Private/plan.md'));
    expect(nested.items[0]).toEqual({ name: redactHash8('attachment.png'), size: 1024 });
    expect(nested.items[1]).toEqual({ text: redactHash8('inline snippet'), ok: true });
    expect(data.pathNull).toEqual({ path: null });

    // Unredacted export preserves original values
    const unredacted = JSON.parse(buf.export(false)) as ExportedDiagnostics;
    expect(unredacted.redacted).toBe(false);
    expect(unredacted.entries[0].data!.path).toBe('Daily/2026-12-20.md');
    expect(unredacted.entries[0].data!.text).toBe('Super secret journal entry');
  });

  it('redacts displayName, deviceName, secretAccessKey, accessKeyId, and token', () => {
    const clock = new FakeClock();
    const buf = new LogBuffer({ clock });

    for (const key of [
      'path',
      'name',
      'text',
      'displayName',
      'deviceName',
      'secretAccessKey',
      'accessKeyId',
      'token',
    ]) {
      expect(REDACTED_KEYS.has(key)).toBe(true);
    }

    buf.append({
      level: 'info',
      msg: 'member and credential context',
      data: {
        displayName: 'Alice Example',
        deviceName: "Alice's MacBook",
        secretAccessKey: 'super-secret-s3-key',
        accessKeyId: 'AKIAEXAMPLEKEYID',
        token: 'invite-token-xyz',
        nested: {
          credentials: {
            accessKeyId: 'nested-key-id',
            secretAccessKey: 'nested-secret',
          },
          members: [{ displayName: 'Bob', deviceName: 'Pixel 9', token: 'tok-9' }],
        },
        role: 'owner',
      },
    });

    const redacted = JSON.parse(
      buf.export(true, {
        displayName: 'Meta Alice',
        deviceName: 'Meta Phone',
        secretAccessKey: 'meta-secret',
        accessKeyId: 'meta-key',
        token: 'meta-token',
        vaultId: 'v-1',
      }),
    ) as ExportedDiagnostics;

    expect(redacted.metadata).toEqual({
      displayName: redactHash8('Meta Alice'),
      deviceName: redactHash8('Meta Phone'),
      secretAccessKey: redactHash8('meta-secret'),
      accessKeyId: redactHash8('meta-key'),
      token: redactHash8('meta-token'),
      vaultId: 'v-1',
    });

    const data = redacted.entries[0].data!;
    expect(data.displayName).toBe(redactHash8('Alice Example'));
    expect(data.deviceName).toBe(redactHash8("Alice's MacBook"));
    expect(data.secretAccessKey).toBe(redactHash8('super-secret-s3-key'));
    expect(data.accessKeyId).toBe(redactHash8('AKIAEXAMPLEKEYID'));
    expect(data.token).toBe(redactHash8('invite-token-xyz'));
    expect(data.role).toBe('owner');
    expect(data.nested).toEqual({
      credentials: {
        accessKeyId: redactHash8('nested-key-id'),
        secretAccessKey: redactHash8('nested-secret'),
      },
      members: [
        {
          displayName: redactHash8('Bob'),
          deviceName: redactHash8('Pixel 9'),
          token: redactHash8('tok-9'),
        },
      ],
    });

    const unredacted = JSON.parse(buf.export(false)) as ExportedDiagnostics;
    expect(unredacted.entries[0].data!.displayName).toBe('Alice Example');
    expect(unredacted.entries[0].data!.secretAccessKey).toBe('super-secret-s3-key');
    expect(unredacted.entries[0].data!.token).toBe('invite-token-xyz');
  });

  it('handles circular references, BigInt, Error, Date, and Uint8Array values safely during export', () => {
    const buf = new LogBuffer();
    const cyclic: Record<string, unknown> = {
      path: 'a.md',
      bytes: new Uint8Array([1, 2, 3]),
      mainPeer: BigInt('1234567890123456789'),
      when: new Date('2026-12-20T00:00:00.000Z'),
      err: new Error('boom'),
    };
    cyclic.self = cyclic;

    buf.append({ level: 'warn', msg: 'cyclic', data: cyclic });

    const exported = JSON.parse(buf.export(true)) as ExportedDiagnostics;
    const data = exported.entries[0].data!;
    expect(data.path).toBe(redactHash8('a.md'));
    expect(data.bytes).toBe('<Uint8Array(3)>');
    expect(data.mainPeer).toBe('1234567890123456789');
    expect(data.when).toBe('2026-12-20T00:00:00.000Z');
    expect(data.err).toEqual({ errorType: 'Error', message: 'boom' });
    expect(data.self).toBe('[Circular]');
  });

  it('retains dirty state when entries are appended during an in-flight flush', async () => {
    const clock = new FakeClock();
    const backing = new InMemoryLocalStore();
    let releaseFirstPut!: () => void;
    let putCount = 0;

    const slowStore: InMemoryLocalStore = Object.assign(Object.create(backing), {
      put: async <T>(store: 'logs', key: string, value: T) => {
        putCount += 1;
        if (putCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstPut = resolve;
          });
        }
        await backing.put(store, key, value);
      },
      get: backing.get.bind(backing),
    });

    const buf = new LogBuffer({ clock });
    buf.startFlush(slowStore);

    buf.append({ level: 'info', msg: 'before-flush' });
    clock.advance(DEFAULT_FLUSH_INTERVAL_MS);

    // Append while the first put is still pending
    buf.append({ level: 'info', msg: 'during-flush' });
    releaseFirstPut();
    await Promise.resolve();
    await Promise.resolve();

    // Next 30s tick must flush the entry added during the first in-flight put
    clock.advance(DEFAULT_FLUSH_INTERVAL_MS);
    await Promise.resolve();
    await Promise.resolve();

    const stored = await backing.get<LogEntry[]>('logs', LOG_BUFFER_STORE_KEY);
    expect(stored?.map((e) => e.msg)).toEqual(['before-flush', 'during-flush']);
    buf.stopFlush();
  });

  it('flushes to LocalStore("logs") every 30 s and can reload persisted entries', async () => {
    const clock = new FakeClock();
    const localStore = new InMemoryLocalStore();
    const buf = new LogBuffer({ clock });

    buf.startFlush(localStore);
    buf.append({ level: 'info', msg: 'first' });

    // Before 30s, nothing flushed yet
    clock.advance(DEFAULT_FLUSH_INTERVAL_MS - 1);
    expect(await localStore.get<LogEntry[]>('logs', LOG_BUFFER_STORE_KEY)).toBeUndefined();

    // At 30s, flushed to 'logs'
    clock.advance(1);
    await Promise.resolve();
    const stored1 = await localStore.get<LogEntry[]>('logs', LOG_BUFFER_STORE_KEY);
    expect(stored1).toHaveLength(1);
    expect(stored1![0].msg).toBe('first');

    // Append another and advance another 30s
    buf.append({ level: 'error', msg: 'second' });
    clock.advance(DEFAULT_FLUSH_INTERVAL_MS);
    await Promise.resolve();
    const stored2 = await localStore.get<LogEntry[]>('logs', LOG_BUFFER_STORE_KEY);
    expect(stored2).toHaveLength(2);
    expect(stored2![1].msg).toBe('second');

    // Stopping flush prevents further periodic writes
    buf.stopFlush();
    buf.append({ level: 'warn', msg: 'third' });
    clock.advance(DEFAULT_FLUSH_INTERVAL_MS * 2);
    await Promise.resolve();
    const stored3 = await localStore.get<LogEntry[]>('logs', LOG_BUFFER_STORE_KEY);
    expect(stored3).toHaveLength(2);

    // A fresh LogBuffer can load persisted entries
    const restored = new LogBuffer({ clock });
    await restored.load(localStore);
    expect(restored.size).toBe(2);
    expect(restored.entries().map((e) => e.msg)).toEqual(['first', 'second']);
  });
});

describe('BackupStatusObservable', () => {
  it('emits initial status immediately and notifies subscribers on updates', () => {
    const observable = new BackupStatusObservable();
    const snapshots: BackupStatus[] = [];

    const unsub = observable.subscribe((s) => snapshots.push(s));
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toEqual({
      lastConfirmedUploadAt: null,
      pending: 0,
      oldestPendingAt: null,
      lastPollAt: null,
      lastError: null,
      storage: null,
      lastOwnerSnapshotAt: null,
      quarantineCount: 0,
    });

    observable.update({ pending: 3, oldestPendingAt: 1000 });
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1].pending).toBe(3);
    expect(snapshots[1].oldestPendingAt).toBe(1000);

    observable.update({
      lastConfirmedUploadAt: 2000,
      pending: 0,
      oldestPendingAt: null,
      readOnlyReason: 'Unsupported format version',
    });
    expect(snapshots).toHaveLength(3);
    expect(snapshots[2].readOnlyReason).toBe('Unsupported format version');

    observable.update({ readOnlyReason: undefined });
    expect(snapshots).toHaveLength(4);
    expect('readOnlyReason' in snapshots[3]).toBe(false);

    unsub();
    observable.update({ lastError: 'network down' });
    expect(snapshots).toHaveLength(4);
    expect(observable.get().lastError).toBe('network down');
  });

  it('sets and clears syncHaltedReason without disturbing readOnlyReason', () => {
    const observable = new BackupStatusObservable();
    const snapshots: BackupStatus[] = [];
    observable.subscribe((s) => snapshots.push(s));

    expect('syncHaltedReason' in snapshots[0]).toBe(false);

    observable.update({
      readOnlyReason: 'Unsupported format version',
      syncHaltedReason: 'removed',
    });
    expect(snapshots[1].syncHaltedReason).toBe('removed');
    expect(snapshots[1].readOnlyReason).toBe('Unsupported format version');

    observable.update({ syncHaltedReason: 'auth-denied' });
    expect(snapshots[2].syncHaltedReason).toBe('auth-denied');
    expect(snapshots[2].readOnlyReason).toBe('Unsupported format version');

    observable.update({ pending: 2 });
    expect(snapshots[3].syncHaltedReason).toBe('auth-denied');

    observable.update({ syncHaltedReason: undefined });
    expect('syncHaltedReason' in snapshots[4]).toBe(false);
    expect(snapshots[4].readOnlyReason).toBe('Unsupported format version');
  });

  it('tracks storage, lastOwnerSnapshotAt, and quarantineCount with defensive storage copies', () => {
    const observable = new BackupStatusObservable();
    const initial = observable.get();
    expect(initial.storage).toBeNull();
    expect(initial.lastOwnerSnapshotAt).toBeNull();
    expect(initial.quarantineCount).toBe(0);

    const storage = { bytes: 1_200_000_000, quotaBytes: 10_000_000_000, at: 5_000, truncated: false };
    observable.update({ storage, lastOwnerSnapshotAt: 4_000, quarantineCount: 3 });

    // Mutating the input or fetched snapshot must not mutate internal state
    storage.bytes = 999;
    const snap = observable.get();
    expect(snap.storage).toEqual({
      bytes: 1_200_000_000,
      quotaBytes: 10_000_000_000,
      at: 5_000,
      truncated: false,
    });
    expect(snap.lastOwnerSnapshotAt).toBe(4_000);
    expect(snap.quarantineCount).toBe(3);

    snap.storage!.bytes = 0;
    expect(observable.get().storage?.bytes).toBe(1_200_000_000);

    observable.update({ storage: null, lastOwnerSnapshotAt: null, quarantineCount: 0 });
    expect(observable.get().storage).toBeNull();
    expect(observable.get().lastOwnerSnapshotAt).toBeNull();
    expect(observable.get().quarantineCount).toBe(0);
  });
});
