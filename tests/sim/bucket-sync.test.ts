import {
  Clock,
  EditorPort,
  InMemoryLocalStore,
  InMemoryObjectStore,
  Logger,
  MemoryDisk,
  ObjectStore,
  ObjectStoreError,
  PlatformEnv,
  Random,
  SecureStore,
  SyncCore,
  createSyncCore,
} from '../../src/core/index';
import { Scheduler } from './scheduler';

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
    // no-op for deterministic manual step simulation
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

function makeEditor(open = true): EditorPort {
  return {
    ignoreNext: () => undefined,
    isEditorOpen: () => open,
  };
}

function makePlatform(onlineRef: { online: boolean }): PlatformEnv {
  return {
    isOnline: () => onlineRef.online,
    isWifiOrDesktop: () => true,
  };
}

interface SimBucketDevice {
  name: string;
  disk: MemoryDisk;
  localStore: InMemoryLocalStore;
  secureStore: SecureStore;
  onlineRef: { online: boolean };
  core: SyncCore;
  restart(): Promise<void>;
}

async function createSimBucketDevice(opts: {
  name: string;
  vaultId: string;
  bucket: InMemoryObjectStore;
  clock: ManualClock;
  seed: number;
}): Promise<SimBucketDevice> {
  const disk = new MemoryDisk(opts.clock);
  const localStore = new InMemoryLocalStore();
  const secureStore = makeSecureStore();
  const onlineRef = { online: true };

  const buildCore = (): SyncCore =>
    createSyncCore({
      vaultId: opts.vaultId,
      ports: {
        objectStore: opts.bucket,
        localStore,
        disk,
        secureStore,
        platform: makePlatform(onlineRef),
        editor: makeEditor(true),
        clock: opts.clock,
        random: makeRandom(opts.seed),
        logger: makeLogger(),
      },
    });

  const dev: SimBucketDevice = {
    name: opts.name,
    disk,
    localStore,
    secureStore,
    onlineRef,
    core: buildCore(),
    async restart() {
      // Simulate abrupt force-kill: do NOT call core.stop() or flushNow()!
      // Instead, discard the in-memory SyncCore instance and construct a fresh
      // one over the same persisted LocalStore, MemoryDisk, and SecureStore.
      dev.core = buildCore();
      await dev.core.start();
    },
  };

  await dev.core.start();
  return dev;
}

async function readAllDiskText(disk: MemoryDisk): Promise<Record<string, string>> {
  const files = await disk.list();
  const out: Record<string, string> = {};
  for (const f of files) {
    const bytes = await disk.read(f.path);
    if (bytes !== null) {
      out[f.path] = decoder.decode(bytes);
    }
  }
  return out;
}

async function convergeBucketDevices(
  devices: SimBucketDevice[],
  bucket: InMemoryObjectStore,
  clock: ManualClock,
): Promise<void> {
  // Disable faults and advance clock past any visibility delay
  bucket.setDuplicateListResults(false);
  bucket.setReorderListResults(null);
  bucket.delayVisibility(0);
  clock.advance(5_000);

  let idleRounds = 0;
  for (let round = 0; round < 30 && idleRounds < 3; round++) {
    let activity = false;
    for (const dev of devices) {
      const up = await dev.core.flushNow();
      if (up.uploaded) {
        activity = true;
      }
    }
    for (const dev of devices) {
      const poll = await dev.core.pollNow();
      if (poll.batchesImported > 0) {
        activity = true;
      }
    }
    if (activity) {
      idleRounds = 0;
    } else {
      idleRounds += 1;
    }
  }
}

describe('Bucket sync simulation (M2)', () => {
  it('CUJ 5: phone killed between outbox write and upload recovers and converges across 3 devices', async () => {
    const clock = new ManualClock();
    const bucket = new InMemoryObjectStore({ now: () => clock.now() });
    const vaultId = 'cuj5vault0000001';

    const desktop = await createSimBucketDevice({
      name: 'desktop',
      vaultId,
      bucket,
      clock,
      seed: 10,
    });
    const phone = await createSimBucketDevice({
      name: 'phone',
      vaultId,
      bucket,
      clock,
      seed: 20,
    });
    const tablet = await createSimBucketDevice({
      name: 'tablet',
      vaultId,
      bucket,
      clock,
      seed: 30,
    });

    // Desktop creates initial note and syncs to all
    await desktop.disk.write('Journal.md', encoder.encode('Day 1\n'));
    await desktop.core.onDiskChange('Journal.md');
    await convergeBucketDevices([desktop, phone, tablet], bucket, clock);

    // Phone types a new paragraph -> persisted to outbox, NOT yet uploaded
    await phone.disk.write('Journal.md', encoder.encode('Day 1\nParagraph from phone before kill\n'));
    await phone.core.onDiskChange('Journal.md');
    expect(await phone.core.outbox.count()).toBeGreaterThan(0);

    // Force-kill phone right between outbox write and upload!
    // Restarting phone must immediately flush the persisted outbox on start().
    await phone.restart();
    expect(await phone.core.outbox.count()).toBe(0);

    // Converge all 3 devices
    await convergeBucketDevices([desktop, phone, tablet], bucket, clock);

    const desktopFiles = await readAllDiskText(desktop.disk);
    const phoneFiles = await readAllDiskText(phone.disk);
    const tabletFiles = await readAllDiskText(tablet.disk);

    expect(desktopFiles['Journal.md']).toBe('Day 1\nParagraph from phone before kill\n');
    expect(phoneFiles).toEqual(desktopFiles);
    expect(tabletFiles).toEqual(desktopFiles);

    await desktop.core.stop();
    await phone.core.stop();
    await tablet.core.stop();
  });

  it('converges 3 SyncCore devices under injected bucket faults and mid-sync crashes', async () => {
    const clock = new ManualClock();
    const bucket = new InMemoryObjectStore({ now: () => clock.now() });
    const scheduler = new Scheduler(202604);
    const vaultId = 'simfaultvault001';

    const devices = await Promise.all([
      createSimBucketDevice({ name: 'dev-a', vaultId, bucket, clock, seed: 101 }),
      createSimBucketDevice({ name: 'dev-b', vaultId, bucket, clock, seed: 202 }),
      createSimBucketDevice({ name: 'dev-c', vaultId, bucket, clock, seed: 303 }),
    ]);

    const paths = ['Alpha.md', 'Beta.md', 'Folder/Gamma.md'];
    const typedTokens: Array<{ path: string; token: string }> = [];

    for (let step = 0; step < 18; step++) {
      // Inject random faults (dropped put/get/list, duplicate list, reordered list, delayed visibility)
      scheduler.injectStoreFaults(bucket, {
        dropRequestProb: 0.4,
        duplicateListProb: 0.5,
        reorderListProb: 0.5,
        maxVisibilityDelayMs: 400,
      });

      const dev = scheduler.pick(devices);
      const path = scheduler.pick(paths);
      const token = `[s${step}-${dev.name}]`;

      const existing = await dev.disk.read(path);
      const prevText = existing ? decoder.decode(existing) : '';
      const nextText = prevText.length > 0 ? `${prevText}\n${token}` : token;

      await dev.disk.write(path, encoder.encode(nextText));
      await dev.core.onDiskChange(path);
      typedTokens.push({ path, token });

      // Periodically simulate a crash between outbox write and upload
      if (step === 5 || step === 12) {
        await dev.restart();
      } else {
        await dev.core.flushNow();
      }

      clock.advance(250);
      const pollerDev = scheduler.pick(devices);
      await pollerDev.core.pollNow();
    }

    // Quiesce without faults and verify full convergence
    await convergeBucketDevices(devices, bucket, clock);

    const snapshot0 = await readAllDiskText(devices[0].disk);
    const snapshot1 = await readAllDiskText(devices[1].disk);
    const snapshot2 = await readAllDiskText(devices[2].disk);

    expect(snapshot1).toEqual(snapshot0);
    expect(snapshot2).toEqual(snapshot0);

    // Zero conflict files
    for (const path of Object.keys(snapshot0)) {
      expect(path).not.toContain('(Conflict');
    }

    // Zero lost edits: every typed token must be present in the converged note
    for (const { path, token } of typedTokens) {
      expect(snapshot0[path]).toBeDefined();
      expect(snapshot0[path]).toContain(token);
    }

    for (const dev of devices) {
      await dev.core.stop();
    }
  });

  it('supports createVault(), checkBucket() (read-only), and redacted exportDiagnostics()', async () => {
    const clock = new ManualClock();
    const bucket = new InMemoryObjectStore({
      now: () => clock.now(),
      metadata: { versioning: 'enabled', lifecycle: 'configured' },
    });
    const disk = new MemoryDisk(clock);
    const localStore = new InMemoryLocalStore();

    const core = createSyncCore({
      vaultId: '',
      ports: {
        objectStore: bucket,
        localStore,
        disk,
        secureStore: makeSecureStore(),
        platform: makePlatform({ online: true }),
        editor: makeEditor(true),
        clock,
        random: makeRandom(999),
        logger: makeLogger(),
      },
    });

    await disk.write('Welcome.md', encoder.encode('Hello vault'));
    const created = await core.createVault();

    expect(created.vaultId).toMatch(/^[a-z2-7]{26}$/);
    expect(created.alreadyExisted).toBe(false);
    expect(core.vaultId).toBe(created.vaultId);

    const check = await core.checkBucket();
    expect(check.ok).toBe(true);
    expect(check.list).toBe('pass');
    expect(check.get).toBe('pass');
    expect(check.vaultJson).toBe('found');
    expect(check.metadata).toEqual({
      versioning: 'enabled',
      lifecycle: 'configured',
      hiddenVersionDays: null,
    });

    core.logBuffer.append({
      level: 'info',
      msg: 'edited file',
      data: { path: 'Secret/Private.md', text: 'sensitive content' },
    });
    const exported = JSON.parse(await core.exportDiagnostics(true));
    expect(exported.redacted).toBe(true);
    expect(exported.metadata.vaultId).toBe(created.vaultId);
    expect(exported.entries[0].data.path).toMatch(/^[0-9a-f]{8}$/);
    expect(exported.entries[0].data.text).toMatch(/^[0-9a-f]{8}$/);

    await core.stop();
  });

  it('falls back to HEAD + PUT in createVault() when bucket rejects If-None-Match with 501', async () => {
    const clock = new ManualClock();
    let conditionalPutAttempts = 0;
    const backing = new InMemoryObjectStore({
      now: () => clock.now(),
      metadata: { versioning: 'enabled', lifecycle: 'none' },
    });
    const bucket: ObjectStore = {
      async put(key, body, opts) {
        if (opts?.ifNoneMatch) {
          conditionalPutAttempts += 1;
          throw new ObjectStoreError(
            'put',
            501,
            'A header you provided implies functionality that has not been implemented.',
          );
        }
        return backing.put(key, body);
      },
      get: (k) => backing.get(k),
      list: (p, o) => backing.list(p, o),
      head: (k) => backing.head(k),
      delete: (ks) => backing.delete(ks),
      getBucketMetadata: () => backing.getBucketMetadata(),
    };
    const disk = new MemoryDisk(clock);
    const localStore = new InMemoryLocalStore();

    const core = createSyncCore({
      vaultId: '',
      ports: {
        objectStore: bucket,
        localStore,
        disk,
        secureStore: makeSecureStore(),
        platform: makePlatform({ online: true }),
        editor: makeEditor(true),
        clock,
        random: makeRandom(1001),
        logger: makeLogger(),
      },
    });

    await disk.write('Hello.md', encoder.encode('B2 vault'));
    const created = await core.createVault();

    expect(created.vaultId).toMatch(/^[a-z2-7]{26}$/);
    expect(created.alreadyExisted).toBe(false);
    expect(conditionalPutAttempts).toBe(1);

    const check = await core.checkBucket();
    expect(check.ok).toBe(true);
    expect(check.vaultJson).toBe('found');
    expect(check.conditionalPut).toBe('fallback');

    // Re-calling createVault with the same ID should detect existing vault.json via HEAD without retrying If-None-Match
    const second = await core.createVault(created.vaultId);
    expect(second.alreadyExisted).toBe(true);
    expect(conditionalPutAttempts).toBe(1);

    await core.stop();
  });
});
