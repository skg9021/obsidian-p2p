import {
  META_QUARANTINE_KEY,
  Quarantine,
  QuarantineEntry,
} from '../../src/core/sync/quarantine';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';

function mkEntry(
  deviceId: string,
  seq: number,
  reason: QuarantineEntry['reason'] = 'unknown-device',
  firstSeenAt = 1000,
): QuarantineEntry {
  return {
    key: `v1/updates/${deviceId}/${String(seq).padStart(12, '0')}`,
    deviceId,
    seq,
    reason,
    firstSeenAt,
  };
}

describe('Quarantine store (§5, Item 14)', () => {
  it('persists entries in LocalStore(meta, quarantine), loads them, and deduplicates by key', async () => {
    const localStore = new InMemoryLocalStore();
    const q1 = new Quarantine(localStore);
    const seen: QuarantineEntry[][] = [];
    const unsub = q1.quarantine$.subscribe((list) => seen.push(list));

    const e2 = mkEntry('dev-a', 2, 'unknown-device', 2000);
    const e1 = mkEntry('dev-a', 1, 'no-key', 1500);
    await q1.add(e2);
    await q1.add(e1);
    // Duplicate key with later timestamp & same reason is a no-op; updated reason preserves earliest firstSeenAt
    await q1.add(mkEntry('dev-a', 1, 'no-key', 9999));
    await q1.add(mkEntry('dev-a', 1, 'removed', 9999));
    unsub();

    expect(q1.list()).toEqual([
      { ...e1, reason: 'removed', firstSeenAt: 1500 },
      e2,
    ]);
    expect(seen).toHaveLength(4); // initial [], add e2, add e1, update e1 reason
    const raw = await localStore.get<QuarantineEntry[]>('meta', META_QUARANTINE_KEY);
    expect(raw).toHaveLength(2);

    // Corrupt entry mixed into storage is safely ignored on reload
    await localStore.put('meta', META_QUARANTINE_KEY, [
      ...(raw ?? []),
      { key: '', deviceId: 'bad', seq: -1, reason: 'invalid', firstSeenAt: NaN },
    ]);
    const q2 = new Quarantine(localStore);
    const loaded = await q2.load();
    expect(loaded).toEqual(q1.list());
    expect(q2.quarantine$.get()).toEqual(q1.list());
  });

  it('computes lowestSeqByDevice across multiple devices and updates as entries drop', async () => {
    const localStore = new InMemoryLocalStore();
    const q = new Quarantine(localStore);
    expect(q.lowestSeqByDevice()).toEqual({});

    const a5 = mkEntry('dev-a', 5, 'foreign-peer');
    const a2 = mkEntry('dev-a', 2, 'bad-signature');
    const b9 = mkEntry('dev-b', 9, 'removed');
    await q.add(a5);
    await q.add(a2);
    await q.add(b9);

    expect(q.lowestSeqByDevice()).toEqual({ 'dev-a': 2, 'dev-b': 9 });

    await q.drop([a2.key]);
    expect(q.lowestSeqByDevice()).toEqual({ 'dev-a': 5, 'dev-b': 9 });

    await q.drop([a5.key, b9.key]);
    expect(q.lowestSeqByDevice()).toEqual({});
  });

  it('recheck iterates in (deviceId, seq) order, drops accepted and missing, retains still-quarantined', async () => {
    const localStore = new InMemoryLocalStore();
    const q = new Quarantine(localStore);
    const a2 = mkEntry('dev-a', 2, 'unknown-device', 100);
    const a1 = mkEntry('dev-a', 1, 'unknown-device', 200);
    const b1 = mkEntry('dev-b', 1, 'removed', 300);
    const b2 = mkEntry('dev-b', 2, 'no-key', 400);
    await q.add(b2);
    await q.add(a2);
    await q.add(b1);
    await q.add(a1);

    const visited: string[] = [];
    const accepted = await q.recheck(async (entry) => {
      visited.push(`${entry.deviceId}:${entry.seq}`);
      if (entry.key === a1.key || entry.key === a2.key) return 'accepted';
      if (entry.key === b1.key) return 'missing';
      return 'still-quarantined';
    });

    expect(visited).toEqual(['dev-a:1', 'dev-a:2', 'dev-b:1', 'dev-b:2']);
    expect(accepted).toEqual([a1.key, a2.key]);
    expect(q.list()).toEqual([b2]);
    expect(q.lowestSeqByDevice()).toEqual({ 'dev-b': 2 });

    // Persisted state matches in-memory list
    const qReload = new Quarantine(localStore);
    expect(await qReload.load()).toEqual([b2]);
  });

  it('persists already-accepted entries if a subsequent tryAccept throws during recheck', async () => {
    const localStore = new InMemoryLocalStore();
    const q = new Quarantine(localStore);
    const a1 = mkEntry('dev-a', 1, 'unknown-device');
    const a2 = mkEntry('dev-a', 2, 'unknown-device');
    await q.add(a1);
    await q.add(a2);

    await expect(
      q.recheck(async (entry) => {
        if (entry.key === a1.key) return 'accepted';
        throw new Error('transient network failure');
      }),
    ).rejects.toThrow('transient network failure');

    expect(q.list()).toEqual([a2]);
    const reloaded = new Quarantine(localStore);
    expect(await reloaded.load()).toEqual([a2]);
  });

  it('drop removes matching keys, ignores unknown keys, and avoids spurious emissions', async () => {
    const localStore = new InMemoryLocalStore();
    const q = new Quarantine(localStore);
    const e1 = mkEntry('dev-a', 1, 'foreign-peer');
    const e2 = mkEntry('dev-a', 2, 'bad-signature');
    await q.add(e1);
    await q.add(e2);

    let emissions = 0;
    const unsub = q.quarantine$.subscribe(() => {
      emissions += 1;
    });
    expect(emissions).toBe(1);

    await q.drop([]);
    await q.drop(['non-existent-key']);
    expect(emissions).toBe(1);

    await q.drop([e1.key, 'non-existent-key']);
    expect(emissions).toBe(2);
    expect(q.list()).toEqual([e2]);
    unsub();

    // Calling add on fresh Quarantine hydrates persisted entries before writing
    const q2 = new Quarantine(localStore);
    const e3 = mkEntry('dev-b', 1, 'no-key');
    await q2.add(e3);
    expect(q2.list()).toEqual([e2, e3]);
  });
});
