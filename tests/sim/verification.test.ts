import { LoroDoc } from 'loro-crdt';
import {
  BucketAddress, Clock, EditorPort, InMemoryLocalStore, InMemoryObjectStore, Logger, MemoryDisk,
  ObjectStore, PlatformEnv, Random, SecureStore, SyncCore, VAULT_DOC_ID, createSyncCore,
  encodeManifestEnvelope, encodeSnapshotEnvelope, loadOrCreate, manifestKey, saveBucketCredential,
  sha256Hex, snapshotKey, textSha256Hex, versionVectorToRecord,
} from '../../src/core/index';

const enc = new TextEncoder(), dec = new TextDecoder();
const ADDR: BucketAddress = { endpoint: 'https://s3.test', region: 'us-east-1', bucket: 'test-bucket' };
const mkClock = (t = 1_000_000): Clock & { advance(ms: number): void } => ({ now: () => t, advance: (ms) => { t += ms; }, setTimeout: () => 0, clearTimeout: () => undefined });
const mkSecure = (): SecureStore => {
  const m = new Map<string, string>(), s: SecureStore = { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), delete: (k) => void m.delete(k) };
  saveBucketCredential(s, { accessKeyId: 'ak-sim', secretAccessKey: 'sk-sim' });
  return s;
};
const mkRand = (s: number): Random => ({ bytes: (n) => Uint8Array.from({ length: n }, () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 24) & 0xff) });
const noopLog: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const openEd: EditorPort = { ignoreNext: () => undefined, isEditorOpen: () => true };

interface SimNode { disk: MemoryDisk; secureStore: SecureStore; onlineRef: { online: boolean }; core: SyncCore; }

function makeNode(vaultId: string, objectStore: ObjectStore, clock: Clock, seed: number, keepFullCopy: boolean): SimNode {
  const disk = new MemoryDisk(clock), secureStore = mkSecure(), onlineRef = { online: true };
  const platform: PlatformEnv = { isOnline: () => onlineRef.online, isWifiOrDesktop: () => true };
  const core = createSyncCore({
    vaultId, bucketAddress: ADDR, settings: { keepFullCopy, autoFetchOnPoll: keepFullCopy },
    ports: { objectStore, localStore: new InMemoryLocalStore(), disk, secureStore, platform, editor: openEd, clock, random: mkRand(seed), logger: noopLog },
  });
  return { disk, secureStore, onlineRef, core };
}

async function joinMember(owner: SimNode, joiner: SimNode, displayName: string, role: 'owner' | 'editor', deviceName: string): Promise<void> {
  const inv = await owner.core.members.createInvite({ displayName, role });
  await joiner.core.members.submitJoinRequest(inv.qrPayload, deviceName);
  await owner.core.members.refreshJoinRequests();
  await owner.core.members.approve(inv.inviteId);
}

const findDocId = (node: SimNode, name: string): string => node.core.vault.getTreeNodes().find((n) => n.kind === 'file' && n.name === name)!.docId!;

async function writeRogueManifest(
  vaultId: string, bucket: InMemoryObjectStore, editor: SimNode, ownerId: string, docId: string, forgedText: string, seed: number, now: number,
): Promise<void> {
  const rogue = bucket.rogue(), edId = loadOrCreate(editor.secureStore), ring = editor.core.members.getKeyRing()!;
  const forged = new LoroDoc();
  forged.import((await editor.core.noteStore.get(docId)).export({ mode: 'snapshot' }));
  forged.setPeerId(edId.mainPeer);
  const t = forged.getText('text');
  if (t.length > 0) t.delete(0, t.length);
  t.insert(0, forgedText);
  forged.commit();

  const snapWire = encodeSnapshotEnvelope({ vaultId, identity: edId, snapshotBytes: forged.export({ mode: 'snapshot' }), createdAt: now, keyRing: ring, epoch: 1, random: mkRand(seed) });
  const snapHash = sha256Hex(snapWire);
  await rogue.put(snapshotKey(vaultId, docId, snapHash), snapWire);

  const vaultWire = encodeSnapshotEnvelope({ vaultId, identity: edId, snapshotBytes: editor.core.vault.export('snapshot'), createdAt: now, keyRing: ring, epoch: 1, random: mkRand(seed + 1) });
  const vaultHash = sha256Hex(vaultWire);
  await rogue.put(snapshotKey(vaultId, VAULT_DOC_ID, vaultHash), vaultWire);

  const covered = { [ownerId]: 99, [edId.deviceId]: 99 };
  const manWire = encodeManifestEnvelope({
    vaultId, identity: edId, manifestNum: 1, createdAt: now, keyRing: ring, epoch: 1, random: mkRand(seed + 2),
    manifest: {
      docs: {
        [VAULT_DOC_ID]: { snapshot: vaultHash, vv: versionVectorToRecord(editor.core.vault.version()), covered },
        [docId]: { snapshot: snapHash, vv: versionVectorToRecord(forged.version()), covered, textHash: textSha256Hex(forgedText) },
      },
    },
  });
  await rogue.put(manifestKey(vaultId, edId.deviceId, 1), manWire);
}

describe('M6 verification simulation (CUJ 12 / Item 30)', () => {
  const para1 = 'Paragraph 1: Q1 baseline budget approved.\n';
  const para2 = 'Paragraph 2: Critical audit reserve that must survive.\n';

  async function runScenario(vaultId: string, compactBeforeTail: boolean, seedBase: number, forgedText: string): Promise<void> {
    const clock = mkClock(), bucket = new InMemoryObjectStore({ now: () => clock.now() });
    const owner = makeNode(vaultId, bucket, clock, seedBase, true);
    const editor = makeNode(vaultId, bucket, clock, seedBase + 10, true);
    const laptop = makeNode(vaultId, bucket, clock, seedBase + 20, false);

    await owner.core.members.createVault({ displayName: 'Alice', deviceName: 'AliceMac' });
    await owner.core.start();
    await owner.disk.write('Budget.md', enc.encode(para1));
    await owner.core.onDiskChange('Budget.md');
    await owner.core.flushNow();
    if (compactBeforeTail) expect((await owner.core.compactNow()).compacted).toBe(true);

    await joinMember(owner, editor, 'Bob', 'editor', 'BobPhone');
    await editor.core.start();
    await editor.core.contentFetcher.waitForQueueIdle();
    expect(dec.decode((await editor.disk.read('Budget.md'))!)).toBe(para1);
    expect(await editor.core.compactNow()).toEqual({ compacted: false, reason: 'not-owner', compactedDocIds: [] });

    await joinMember(owner, laptop, 'Carol', 'editor', 'NewLaptop');
    await owner.disk.write('Budget.md', enc.encode(para1 + para2));
    await owner.core.onDiskChange('Budget.md');
    await owner.core.flushNow();

    await writeRogueManifest(vaultId, bucket, editor, owner.core.deviceId, findDocId(owner, 'Budget.md'), forgedText, seedBase + 30, clock.now());

    // Owners go offline before the newly linked device starts up
    owner.onlineRef.online = false;
    await owner.core.stop();

    await laptop.core.start();
    await laptop.core.fetch('Budget.md');

    const ignored = laptop.core.warnings$.get().filter((w) => w.kind === 'ignored-manifest');
    expect(ignored.length).toBeGreaterThanOrEqual(1);
    expect(ignored[0].message).toContain('BobPhone');
    expect(dec.decode((await laptop.disk.read('Budget.md'))!)).toBe(para1 + para2);

    await editor.core.stop();
    await laptop.core.stop();
  }

  it('CUJ 12: ignores forged non-owner manifest while owners are offline, warns, and recovers full text from owner manifest + tail', () =>
    runScenario('m6cuj12vault0001', true, 10, '# Budget\nMissing paragraphs.\n'));

  it('ignores non-owner manifest when no owner manifest exists yet and replays from seq 1 while owners are offline', () =>
    runScenario('m6cuj12vault0002', false, 50, para1));
});
