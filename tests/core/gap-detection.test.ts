import {
  BucketAddress, Clock, DAY_MS, EditorPort, InMemoryLocalStore, InMemoryObjectStore, Logger,
  MemoryDisk, ObjectStore, PlatformEnv, RESTORE_HIDDEN_FILE_HELP_PATH, Random, SecureStore,
  SyncCore, createSyncCore, saveBucketCredential, updateKey,
} from '../../src/core/index';

const enc = new TextEncoder(), dec = new TextDecoder();
const ADDR: BucketAddress = { endpoint: 'https://s3.test', region: 'us-east-1', bucket: 'test-bucket' };
const mkClock = (t = 1_000_000): Clock & { advance(ms: number): void } => ({ now: () => t, advance: (ms) => { t += ms; }, setTimeout: () => 0, clearTimeout: () => undefined });
const mkSecure = (): SecureStore => {
  const m = new Map<string, string>(), s: SecureStore = { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), delete: (k) => void m.delete(k) };
  saveBucketCredential(s, { accessKeyId: 'ak-gap', secretAccessKey: 'sk-gap' });
  return s;
};
const mkRand = (s: number): Random => ({ bytes: (n) => Uint8Array.from({ length: n }, () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 24) & 0xff) });
const noopLog: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const openEd: EditorPort = { ignoreNext: () => undefined, isEditorOpen: () => true };

interface GapNode { disk: MemoryDisk; onlineRef: { online: boolean }; core: SyncCore; }

function makeNode(vaultId: string, objectStore: ObjectStore, clock: Clock, seed: number): GapNode {
  const disk = new MemoryDisk(clock), onlineRef = { online: true };
  const platform: PlatformEnv = { isOnline: () => onlineRef.online, isWifiOrDesktop: () => true };
  const core = createSyncCore({
    vaultId, bucketAddress: ADDR, gcGraceDays: 180, gcIntervalDays: 7,
    settings: { keepFullCopy: true, autoFetchOnPoll: true },
    ports: { objectStore, localStore: new InMemoryLocalStore(), disk, secureStore: mkSecure(), platform, editor: openEd, clock, random: mkRand(seed), logger: noopLog },
  });
  return { disk, onlineRef, core };
}

async function setupPair(vaultId: string, seedBase: number) {
  const clock = mkClock();
  const bucket = new InMemoryObjectStore({ now: () => clock.now(), metadata: { versioning: 'enabled', lifecycle: 'configured', hiddenVersionDays: 30 } });
  const owner = makeNode(vaultId, bucket, clock, seedBase), editor = makeNode(vaultId, bucket, clock, seedBase + 10);
  await owner.core.members.createVault({ displayName: 'Alice', deviceName: 'OwnerMac' });
  await owner.core.start();
  const inv = await owner.core.members.createInvite({ displayName: 'Bob', role: 'editor' });
  await editor.core.members.submitJoinRequest(inv.qrPayload, 'BobLaptop');
  await owner.core.members.refreshJoinRequests();
  await owner.core.members.approve(inv.inviteId);
  await editor.core.start();
  return { clock, bucket, owner, editor };
}

async function writeAndFlush(node: GapNode, path: string, text: string): Promise<number> {
  await node.disk.write(path, enc.encode(text));
  await node.core.onDiskChange(path);
  return (await node.core.flushNow()).seq!;
}

describe('M7 gap detection with real OwnerGarbageCollector (Item 35)', () => {
  it('catches up from owner snapshots without missing-update warning when offline longer than gcGraceDays', async () => {
    const vaultId = 'm7gapvault000001';
    const { clock, bucket, owner, editor: slow } = await setupPair(vaultId, 10);

    const s1 = await writeAndFlush(owner, 'Fetched.md', 'v1\n');
    await slow.core.pollNow();
    expect(dec.decode((await slow.disk.read('Fetched.md'))!)).toBe('v1\n');

    // Slow device goes offline for longer than gcGraceDays (180 days)
    slow.onlineRef.online = false;
    const s2 = await writeAndFlush(owner, 'Fetched.md', 'v1\nv2\n');
    const s3 = await writeAndFlush(owner, 'CreatedOffline.md', 'created while slow offline\n');
    expect((await owner.core.compactNow()).compacted).toBe(true);

    clock.advance(182 * DAY_MS);
    await owner.core.pollNow(); // poll step 8 runs real OwnerGarbageCollector

    expect(owner.core.status$.get().storage).not.toBeNull();
    expect(await bucket.head(updateKey(vaultId, owner.core.deviceId, s1))).toBe(false);
    expect(await bucket.head(updateKey(vaultId, owner.core.deviceId, s2))).toBe(false);
    expect(await bucket.head(updateKey(vaultId, owner.core.deviceId, s3))).toBe(false);

    // Post-GC update forces slow device to observe a skip <= globalCovered[owner]
    await writeAndFlush(owner, 'Fetched.md', 'v1\nv2\nv4\n');
    slow.onlineRef.online = true;
    await slow.core.pollNow();
    await slow.core.contentFetcher.waitForQueueIdle();

    expect(slow.core.warnings$.get().filter((w) => w.kind === 'missing-update')).toEqual([]);
    expect(dec.decode((await slow.disk.read('Fetched.md'))!)).toBe('v1\nv2\nv4\n');
    expect(dec.decode((await slow.disk.read('CreatedOffline.md'))!)).toBe('created while slow offline\n');

    await owner.core.stop();
    await slow.core.stop();
  });

  it('emits missing-update warning on simulateHide above globalCovered and clears on simulateRestore + retryQuarantine() / pollNow()', async () => {
    const vaultId = 'm7gapvault000002';
    const { bucket, owner, editor } = await setupPair(vaultId, 30);

    await writeAndFlush(owner, 'Doc.md', 's1\n');
    expect((await owner.core.compactNow()).compacted).toBe(true);
    await editor.core.pollNow();
    expect(dec.decode((await editor.disk.read('Doc.md'))!)).toBe('s1\n');

    const k2 = updateKey(vaultId, owner.core.deviceId, await writeAndFlush(owner, 'Doc.md', 's1\ns2\n'));
    await writeAndFlush(owner, 'Doc.md', 's1\ns2\ns3\n');
    bucket.simulateHide(k2);
    await editor.core.pollNow();
    expect(editor.core.warnings$.get().some((w) => w.kind === 'missing-update' && w.key === k2 && w.helpPath === RESTORE_HIDDEN_FILE_HELP_PATH)).toBe(true);

    bucket.simulateRestore(k2);
    await editor.core.retryQuarantine();
    expect(editor.core.warnings$.get().filter((w) => w.kind === 'missing-update')).toEqual([]);
    expect(dec.decode((await editor.disk.read('Doc.md'))!)).toBe('s1\ns2\ns3\n');

    const k4 = updateKey(vaultId, owner.core.deviceId, await writeAndFlush(owner, 'Doc.md', 's1\ns2\ns3\ns4\n'));
    await writeAndFlush(owner, 'Doc.md', 's1\ns2\ns3\ns4\ns5\n');
    bucket.simulateHide(k4);
    await editor.core.pollNow();
    expect(editor.core.warnings$.get().some((w) => w.kind === 'missing-update' && w.key === k4)).toBe(true);

    bucket.simulateRestore(k4);
    await editor.core.pollNow();
    expect(editor.core.warnings$.get().filter((w) => w.kind === 'missing-update')).toEqual([]);
    expect(dec.decode((await editor.disk.read('Doc.md'))!)).toBe('s1\ns2\ns3\ns4\ns5\n');

    await owner.core.stop();
    await editor.core.stop();
  });
});
