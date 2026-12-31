import {
  Clock,
  EditorPort,
  InMemoryLocalStore,
  InMemoryObjectStore,
  Logger,
  MemoryDisk,
  ObjectStore,
  PlatformEnv,
  Random,
  SecureStore,
  SyncCore,
  SyncNotice,
  createSyncCore,
  isPlaceholderFrontmatter,
} from '../../src/core/index';
import { OFFLINE_FETCH_NOTICE } from '../../src/core/sync/content-fetcher';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class ManualClock implements Clock {
  private current = 1_000_000;

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += ms;
  }

  setTimeout(_fn: () => void, _ms: number): unknown {
    return 0;
  }

  clearTimeout(_handle: unknown): void {
    // deterministic manual clock
  }
}

function makeSecureStore(): SecureStore {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    delete: (k) => {
      map.delete(k);
    },
  };
}

function makeRandom(seed: number): Random {
  let state = seed >>> 0;
  return {
    bytes(n: number): Uint8Array {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[i] = (state >>> 24) & 0xff;
      }
      return out;
    },
  };
}

function makeLogger(): Logger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function makeEditor(): EditorPort {
  return {
    ignoreNext: () => undefined,
    isEditorOpen: () => true,
  };
}

function makePlatform(onlineRef: { online: boolean }): PlatformEnv {
  return {
    isOnline: () => onlineRef.online,
    isWifiOrDesktop: () => true,
  };
}

interface CatchUpDevice {
  disk: MemoryDisk;
  localStore: InMemoryLocalStore;
  onlineRef: { online: boolean };
  notices: SyncNotice[];
  core: SyncCore;
}

async function createDevice(opts: {
  vaultId: string;
  objectStore: ObjectStore;
  clock: ManualClock;
  seed: number;
  keepFullCopy?: boolean;
}): Promise<CatchUpDevice> {
  const disk = new MemoryDisk(opts.clock);
  const localStore = new InMemoryLocalStore();
  const onlineRef = { online: true };
  const notices: SyncNotice[] = [];

  const core = createSyncCore({
    vaultId: opts.vaultId,
    settings:
      opts.keepFullCopy !== undefined
        ? { keepFullCopy: opts.keepFullCopy }
        : undefined,
    ports: {
      objectStore: opts.objectStore,
      localStore,
      disk,
      secureStore: makeSecureStore(),
      platform: makePlatform(onlineRef),
      editor: makeEditor(),
      clock: opts.clock,
      random: makeRandom(opts.seed),
      logger: makeLogger(),
    },
  });

  core.notices$.subscribe((n) => notices.push(n));
  await core.start();
  return { disk, localStore, onlineRef, notices, core };
}

describe('Catch-up and on-demand fetch simulation (CUJ 2 & CUJ 6)', () => {
  it('3 devices edit & compact -> fresh 4th device catches up to placeholders without downloading note content, then fetches note & attachment on demand to exact parity', async () => {
    const clock = new ManualClock();
    const bucket = new InMemoryObjectStore({ now: () => clock.now() });
    const vaultId = 'catchupvault0001';

    // 1. Three existing devices create, edit, and sync notes + an embedded binary attachment
    const dev1 = await createDevice({ vaultId, objectStore: bucket, clock, seed: 10 });
    const dev2 = await createDevice({ vaultId, objectStore: bucket, clock, seed: 20 });
    const dev3 = await createDevice({ vaultId, objectStore: bucket, clock, seed: 30 });

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    await dev1.disk.write(
      'Notes/Project.md',
      encoder.encode('# Project\n![[Assets/diagram.png]]\nLine from dev1\n'),
    );
    await dev1.core.onDiskChange('Notes/Project.md');
    await dev1.disk.write('Assets/diagram.png', pngBytes);
    await dev1.core.onDiskChange('Assets/diagram.png');
    await dev1.core.flushNow();

    await dev2.core.pollNow();
    await dev3.core.pollNow();

    // Dev2 edits Project.md and creates a second note
    const p2 = decoder.decode((await dev2.disk.read('Notes/Project.md'))!);
    await dev2.disk.write('Notes/Project.md', encoder.encode(`${p2}Line from dev2\n`));
    await dev2.core.onDiskChange('Notes/Project.md');
    await dev2.disk.write('Notes/Reference.md', encoder.encode('Reference note body\n'));
    await dev2.core.onDiskChange('Notes/Reference.md');
    await dev2.core.flushNow();

    // Dev3 polls and compacts (writing snapshots + cumulative manifest)
    await dev1.core.pollNow();
    await dev3.core.pollNow();
    const compactRes = await dev3.core.compactor.compactNow();
    expect(compactRes.compacted).toBe(true);

    // Dev3 makes one more post-compaction edit to Project.md (tail batch after manifest)
    const p3 = decoder.decode((await dev3.disk.read('Notes/Project.md'))!);
    await dev3.disk.write('Notes/Project.md', encoder.encode(`${p3}Tail line from dev3\n`));
    await dev3.core.onDiskChange('Notes/Project.md');
    await dev3.core.flushNow();

    await dev1.core.pollNow();
    await dev2.core.pollNow();

    const expectedProject = decoder.decode((await dev1.disk.read('Notes/Project.md'))!);
    expect(expectedProject).toContain('Line from dev1');
    expect(expectedProject).toContain('Line from dev2');
    expect(expectedProject).toContain('Tail line from dev3');
    expect(decoder.decode((await dev2.disk.read('Notes/Project.md'))!)).toBe(expectedProject);
    expect(decoder.decode((await dev3.disk.read('Notes/Project.md'))!)).toBe(expectedProject);

    // 2. Fresh 4th device links with keepFullCopy: false and spy on ObjectStore.get
    const dev4GetKeys: string[] = [];
    const spyStoreForDev4: ObjectStore = {
      put: (k, b, o) => bucket.put(k, b, o),
      list: (p, o) => bucket.list(p, o),
      head: (k) => bucket.head(k),
      delete: (ks) => bucket.delete(ks),
      getBucketMetadata: () => bucket.getBucketMetadata(),
      get: async (k) => {
        dev4GetKeys.push(k);
        return bucket.get(k);
      },
    };

    const dev4 = await createDevice({
      vaultId,
      objectStore: spyStoreForDev4,
      clock,
      seed: 40,
      keepFullCopy: false,
    });

    // Fresh 4th device MUST see the full file tree as placeholders WITHOUT
    // downloading any note snapshots or attachment blobs!
    const projectPlaceholderBytes = await dev4.disk.read('Notes/Project.md');
    const refPlaceholderBytes = await dev4.disk.read('Notes/Reference.md');
    const diagramPlaceholderBytes = await dev4.disk.read('Assets/diagram.png');

    expect(projectPlaceholderBytes).not.toBeNull();
    expect(isPlaceholderFrontmatter(projectPlaceholderBytes!)).toBe(true);
    expect(refPlaceholderBytes).not.toBeNull();
    expect(isPlaceholderFrontmatter(refPlaceholderBytes!)).toBe(true);
    expect(diagramPlaceholderBytes).toEqual(new Uint8Array(0));

    // Verify no note snapshots or blobs were downloaded during catch-up
    const downloadedNoteSnaps = dev4GetKeys.filter(
      (k) => k.includes('/snapshots/docs/') && !k.includes('/snapshots/docs/vault/'),
    );
    const downloadedBlobs = dev4GetKeys.filter((k) => k.includes('/blobs/'));
    expect(downloadedNoteSnaps).toEqual([]);
    expect(downloadedBlobs).toEqual([]);

    // 3. Attempting to fetch while offline leaves placeholder intact & emits "Connect to fetch."
    dev4.onlineRef.online = false;
    await dev4.core.fetch('Notes/Project.md');
    expect(isPlaceholderFrontmatter((await dev4.disk.read('Notes/Project.md'))!)).toBe(true);
    expect(dev4.notices.some((n) => n.message === OFFLINE_FETCH_NOTICE)).toBe(true);

    // 4. Come online and fetch Project.md + embedded Assets/diagram.png on demand (CUJ 6)
    dev4.onlineRef.online = true;
    await dev4.core.fetch('Notes/Project.md');
    await dev4.core.fetch('Assets/diagram.png');

    expect(decoder.decode((await dev4.disk.read('Notes/Project.md'))!)).toBe(expectedProject);
    expect(await dev4.disk.read('Assets/diagram.png')).toEqual(pngBytes);
    // Unopened Reference.md remains a placeholder
    expect(isPlaceholderFrontmatter((await dev4.disk.read('Notes/Reference.md'))!)).toBe(true);

    // 5. Free up space on Notes/Project.md turns it back into a placeholder safely
    const freeRes = await dev4.core.freeUpSpace(['Notes/Project.md']);
    expect(freeRes).toEqual({ freed: ['Notes/Project.md'], skipped: [] });
    expect(isPlaceholderFrontmatter((await dev4.disk.read('Notes/Project.md'))!)).toBe(true);

    // Re-fetching restores exact content parity again
    await dev4.core.fetch('Notes/Project.md');
    expect(decoder.decode((await dev4.disk.read('Notes/Project.md'))!)).toBe(expectedProject);

    await dev1.core.stop();
    await dev2.core.stop();
    await dev3.core.stop();
    await dev4.core.stop();
  });

  it('freshly onboarded device fetches uncompacted note even after another device compacted vault without holding that note', async () => {
    const vaultId = 'catchupvault0002';
    const clock = new ManualClock();
    const bucket = new InMemoryObjectStore({ now: () => clock.now() });

    // Device 1 creates "Still in Progress Tasks.md" with real content and uploads
    const dev1 = await createDevice({
      vaultId,
      objectStore: bucket,
      clock,
      seed: 101,
      keepFullCopy: false,
    });
    const expectedText = '# Still in Progress Tasks\n- [ ] Ship R1\n- [ ] Test on iPad\n';
    await dev1.disk.write('Still in Progress Tasks.md', encoder.encode(expectedText));
    await dev1.core.onDiskChange('Still in Progress Tasks.md');
    await dev1.core.flushNow();

    // Device 2 (keepFullCopy: false) polls dev1 (gets vault tree only, never opens the note)
    // and runs compaction -> manifest covers dev1's vault batch, but omits the uncompacted note.
    const dev2 = await createDevice({
      vaultId,
      objectStore: bucket,
      clock,
      seed: 102,
      keepFullCopy: false,
    });
    await dev2.core.pollNow();
    expect(isPlaceholderFrontmatter((await dev2.disk.read('Still in Progress Tasks.md'))!)).toBe(
      true,
    );
    const compactRes = await dev2.core.compactNow();
    expect(compactRes.compacted).toBe(true);

    // Fresh Device 3 (newly onboarded iPad) links via catchUpVault() and opens the note
    const dev3 = await createDevice({
      vaultId,
      objectStore: bucket,
      clock,
      seed: 103,
      keepFullCopy: false,
    });
    expect(isPlaceholderFrontmatter((await dev3.disk.read('Still in Progress Tasks.md'))!)).toBe(
      true,
    );

    await dev3.core.fetch('Still in Progress Tasks.md');
    expect(decoder.decode((await dev3.disk.read('Still in Progress Tasks.md'))!)).toBe(
      expectedText,
    );

    await dev1.core.stop();
    await dev2.core.stop();
    await dev3.core.stop();
  });
});
