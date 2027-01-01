import { LoroDoc } from 'loro-crdt';
import { HistoryService } from '../../src/core/history/history.service';
import type { HistoryItem } from '../../src/core/history/history-types';
import {
  Clock, DeviceIdentity, FORMAT_VERSION, HistoryProvider, InMemoryLocalStore, InMemoryObjectStore,
  KeyRing, Logger, MIN_READER_VERSION, MemoryDisk, ObjectStore, Random, SecureStore, SyncCore,
  SyncNotice, createSyncCore, dataKey, decodeEnvelope, encodeEnvelope, fetchLatestKeyRing,
  generateVaultId, loadOrCreate, openPayload, parseSeq, saveBucketCredential, sealPayload, updateKey,
} from '../../src/core/index';

const enc = new TextEncoder(), dec = new TextDecoder(), noop = () => undefined;
const ADDR = { endpoint: 'https://s3.sim.test', region: 'us-east-1', bucket: 'r2-collab-sim' };
const CRED = { accessKeyId: 'AKIA-SIM-M5', secretAccessKey: 'SECRET-SIM-M5' };
const noopLog: Logger = { debug: noop, info: noop, warn: noop, error: noop };
const makeClock = (): Clock & { advance(ms: number): void } => {
  let t = 1_700_000_000_000;
  return { now: () => t, advance: (ms) => { t += ms; }, setTimeout: () => 0, clearTimeout: noop };
};
const makeSecure = (): SecureStore => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), delete: (k) => void m.delete(k) };
};
const makeRandom = (seed: number): Random => {
  let s = seed >>> 0;
  return { bytes: (n) => Uint8Array.from({ length: n }, () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 24) & 0xff) };
};
const readText = async (disk: MemoryDisk, p: string): Promise<string | null> => { const b = await disk.read(p); return b ? dec.decode(b) : null; };

interface CollabNode { disk: MemoryDisk; identity: DeviceIdentity; notices: SyncNotice[]; core: SyncCore; }

function makeNode(vaultId: string, bucket: ObjectStore, clock: Clock, seed: number): CollabNode {
  const disk = new MemoryDisk(clock), secureStore = makeSecure(), notices: SyncNotice[] = [];
  saveBucketCredential(secureStore, CRED);
  const identity = loadOrCreate(secureStore, makeRandom(seed));
  let historySvc: HistoryService | null = null;
  const historyProvider: HistoryProvider = {
    getHistory: async (docId) => (historySvc ? historySvc.getNoteHistory(docId) : []),
    revert: async (docId, frontier) => { if (historySvc) await historySvc.revert(docId, frontier); },
  };
  const core = createSyncCore({
    vaultId, bucketAddress: ADDR, historyProvider,
    ports: {
      objectStore: bucket, localStore: new InMemoryLocalStore(), disk, secureStore, clock, random: makeRandom(seed + 500), logger: noopLog,
      platform: { isOnline: () => true, isWifiOrDesktop: () => true }, editor: { ignoreNext: noop, isEditorOpen: () => true },
    },
  });
  historySvc = new HistoryService({ noteStore: core.noteStore, vault: core.vault, logger: noopLog, resolveAuthor: (peer) => core.resolveAuthor(peer) });
  core.notices$.subscribe((n) => notices.push(n));
  return { disk, identity, notices, core };
}

async function joinEditor(
  owner: CollabNode, vaultId: string, bucket: ObjectStore, clock: Clock, seed: number, displayName: string, deviceName: string,
): Promise<CollabNode> {
  const inv = await owner.core.members.createInvite({ displayName, role: 'editor' });
  const node = makeNode(vaultId, bucket, clock, seed);
  await node.core.members.submitJoinRequest(inv.qrPayload, deviceName);
  await node.core.start();
  await owner.core.members.approve(inv.inviteId);
  await node.core.onAppForeground();
  return node;
}

async function writeAndFlush(node: CollabNode, path: string, text: string): Promise<number | undefined> {
  await node.disk.write(path, enc.encode(text));
  await node.core.onDiskChange(path);
  return (await node.core.flushNow()).seq;
}

async function uploadRogueEdit(
  rogueStore: ObjectStore, vaultId: string, signer: DeviceIdentity, ring: KeyRing,
  epoch: number, seq: number, docId: string, doc: LoroDoc, append: string, createdAt: number, seed: number,
): Promise<string> {
  const fromVv = doc.version(), text = doc.getText('text');
  text.insert(text.length, append);
  doc.commit();
  const partBytes = doc.export({ mode: 'update', from: fromVv });
  const key = dataKey(vaultId, epoch, ring.secrets.find((s) => s.epoch === epoch)!.secret);
  const wire = encodeEnvelope(
    {
      kind: 'batch', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION,
      pluginVersion: '0.3.0', loroVersion: '1.21.1', encryption: 'data-key', epoch,
      vaultId, deviceId: signer.deviceId, publicKey: signer.publicKey, seq, createdAt,
      parts: [{ docId, offset: 0, length: partBytes.length }],
    },
    (hdr) => sealPayload(key, partBytes, hdr, makeRandom(seed)),
    (b) => signer.sign(b),
  );
  const objKey = updateKey(vaultId, signer.deviceId, seq);
  await rogueStore.put(objKey, wire);
  return objKey;
}

describe('M5 exit simulation: async history/revert and removal with key rotation + adoption', () => {
  it('resolves "displayName (deviceName)" and "Initial content" after async edits and syncs revert to both', async () => {
    const clock = makeClock(), bucket = new InMemoryObjectStore({ now: () => clock.now() });
    const vaultId = generateVaultId(makeRandom(11));
    const alice = makeNode(vaultId, bucket, clock, 10);
    await alice.core.members.createVault({ displayName: 'Alice Ng', deviceName: 'Alice Mac' });
    await alice.core.start();
    const bob = await joinEditor(alice, vaultId, bucket, clock, 20, 'Bob Chen', 'Bob iPhone');

    await writeAndFlush(alice, 'Plan.md', '# Plan\nInitial draft\n');
    await bob.core.pollNow();
    await writeAndFlush(alice, 'Plan.md', '# Plan\nInitial draft\nAlice async edit\n');
    await writeAndFlush(bob, 'Plan.md', '# Plan\nInitial draft\nBob async edit\n');
    await alice.core.pollNow();
    await bob.core.pollNow();

    const merged = await readText(alice.disk, 'Plan.md');
    expect(merged).toBe(await readText(bob.disk, 'Plan.md'));
    expect(merged).toContain('Alice async edit');
    expect(merged).toContain('Bob async edit');

    const history = (await alice.core.history('Plan.md')) as HistoryItem[];
    expect(history.some((h) => h.peerName === 'Initial content' && h.author.kind === 'initial')).toBe(true);
    const aliceEdit = history.find((h) => h.peerName === 'Alice Ng (Alice Mac)');
    const bobEdit = history.find((h) => h.peerName === 'Bob Chen (Bob iPhone)');
    expect(aliceEdit?.author).toMatchObject({ kind: 'member', displayName: 'Alice Ng', deviceName: 'Alice Mac', removed: false });
    expect(bobEdit?.author).toMatchObject({ kind: 'member', displayName: 'Bob Chen', deviceName: 'Bob iPhone', removed: false });

    await alice.core.revert('Plan.md', aliceEdit!.frontiers);
    await alice.core.flushNow();
    await bob.core.pollNow();
    const reverted = '# Plan\nInitial draft\nAlice async edit\n';
    expect([await readText(alice.disk, 'Plan.md'), await readText(bob.disk, 'Plan.md')]).toEqual([reverted, reverted]);
    const bobHistory = (await bob.core.history('Plan.md')) as HistoryItem[];
    expect(bobHistory.some((h) => h.peerName === 'Alice Ng (Alice Mac)' && h.message === 'Reverted to earlier version')).toBe(true);
    await Promise.all([alice, bob].map((n) => n.core.stop()));
  });

  it('blocks removed rogue from epoch n+1, quarantines post-cutoff batches, and converges via slow-member adopts heartbeat', async () => {
    const clock = makeClock(), bucket = new InMemoryObjectStore({ now: () => clock.now() });
    const vaultId = generateVaultId(makeRandom(22));
    const alice = makeNode(vaultId, bucket, clock, 30);
    await alice.core.members.createVault({ displayName: 'Alice Ng', deviceName: 'Alice Mac' });
    await alice.core.start();
    const bob = await joinEditor(alice, vaultId, bucket, clock, 40, 'Bob Chen', 'Bob iPhone');
    const carol = await joinEditor(alice, vaultId, bucket, clock, 50, 'Carol Diaz', 'Carol Laptop');

    // Sync baseline + Bob seq=1 across all 3 (aligns all to epoch n), then Bob uploads seq=2 before Alice polls
    await writeAndFlush(alice, 'Shared.md', 'Baseline\n');
    await Promise.all([bob.core.pollNow(), carol.core.pollNow()]);
    await writeAndFlush(bob, 'Shared.md', 'Baseline\nBob seq1\n');
    await alice.core.pollNow();
    await Promise.all([bob.core.pollNow(), carol.core.pollNow()]);
    await writeAndFlush(bob, 'Shared.md', 'Baseline\nBob seq1\nBob seq2\n');

    const sharedDocId = alice.core.getView().entries.get('Shared.md')!.docId;
    const preEpoch = alice.core.members.state()!.epoch.n, nextEpoch = preEpoch + 1;
    const bobOldRing = bob.core.members.getKeyRing()!, rogueStore = bucket.rogue();
    const rogueDoc = (await bob.core.noteStore.get(sharedDocId)).fork();
    rogueDoc.setPeerId(bob.identity.mainPeer);
    rogueDoc.setRecordTimestamp(true);

    // Owner removes Bob (cutoff=2, rotates to epoch n+1); delay visibility so Carol is a slow active member
    const bobPersonId = alice.core.members.state()!.knownDevices.get(bob.core.deviceId)!.personId;
    bucket.delayVisibility(10_000);
    await alice.core.members.removeMember({ personId: bobPersonId });
    bucket.delayVisibility(0);

    // Bob's rogue uploads post-cutoff seq=3; slow member Carol imports it, builds on it; rogue also uploads seq=4
    const seq3Key = await uploadRogueEdit(rogueStore, vaultId, bob.identity, bobOldRing, preEpoch, 3, sharedDocId, rogueDoc, 'Bob post-cutoff race seq3\n', clock.now(), 801);
    await carol.core.pollNow();
    const carolWithSeq3 = (await readText(carol.disk, 'Shared.md'))!;
    expect(carolWithSeq3).toContain('Bob post-cutoff race seq3');
    await writeAndFlush(carol, 'Shared.md', `${carolWithSeq3}Carol built on seq3\n`);
    const seq4Key = await uploadRogueEdit(rogueStore, vaultId, bob.identity, bobOldRing, preEpoch, 4, sharedDocId, rogueDoc, 'Bob unadopted seq4\n', clock.now(), 802);

    // Removal + epoch n+1 become visible: Alice quarantines both post-cutoff batches
    clock.advance(15_000);
    await alice.core.pollNow();
    expect(alice.core.quarantine$.get().map((e) => [e.key, e.reason])).toEqual([[seq3Key, 'removed'], [seq4Key, 'removed']]);
    expect(await readText(alice.disk, 'Shared.md')).not.toContain('Bob post-cutoff race seq3');

    // Slow member Carol polls with zero user action -> folds removal + epoch n+1 and emits adopts heartbeat
    const carolSeqBefore = Math.max(0, ...(await bucket.list(`${vaultId}/updates/${carol.core.deviceId}/`)).entries.map((e) => parseSeq(e.key)));
    await carol.core.pollNow();
    const carolAdoptEnv = decodeEnvelope((await bucket.get(updateKey(vaultId, carol.core.deviceId, carolSeqBefore + 1)))!);
    expect([carolAdoptEnv.header.epoch, carolAdoptEnv.header.adopts]).toEqual([nextEpoch, { [bob.core.deviceId]: 3 }]);

    // Alice polls with zero user action -> adopts seq=3 (unlocking Carol's edit), keeps seq=4 quarantined
    await alice.core.pollNow();
    expect(alice.core.quarantine$.get().map((e) => [e.key, e.reason])).toEqual([[seq4Key, 'removed']]);

    // Alice writes under epoch n+1; Bob's rogue cannot decrypt it; Carol converges with zero user action
    const nextEpSeq = (await writeAndFlush(alice, 'PostRemoval.md', 'Next epoch confidential update\n'))!;
    const aliceNextEpEnv = decodeEnvelope((await rogueStore.get(updateKey(vaultId, alice.core.deviceId, nextEpSeq)))!);
    expect(aliceNextEpEnv.header.epoch).toBe(nextEpoch);
    const rogueFetched = await fetchLatestKeyRing(rogueStore, vaultId, bob.core.deviceId, bob.identity.x25519PrivateKey());
    expect(rogueFetched?.keyRing.secrets.some((s) => s.epoch === nextEpoch)).toBe(false);
    expect(openPayload(bobOldRing, nextEpoch, aliceNextEpEnv.payload, aliceNextEpEnv.headerBytes)).toEqual({ ok: false, reason: 'no-key' });

    await carol.core.pollNow();
    const finalShared = await readText(alice.disk, 'Shared.md');
    expect(finalShared).toBe(await readText(carol.disk, 'Shared.md'));
    expect(finalShared).toContain('Bob post-cutoff race seq3');
    expect(finalShared).toContain('Carol built on seq3');
    expect(finalShared).not.toContain('Bob unadopted seq4');
    expect(await readText(carol.disk, 'PostRemoval.md')).toBe('Next epoch confidential update\n');

    // Bob's honest SyncCore halts on removal
    await bob.core.pollNow();
    expect([bob.core.status$.get().syncHaltedReason, bob.notices.some((n) => n.kind === 'removed'), (await bob.core.flushNow()).uploaded]).toEqual(['removed', true, false]);
    expect(() => bucket.plaintextScan(['Next epoch confidential update', 'PostRemoval.md', 'Shared.md', 'Alice Ng', 'Bob Chen', 'Carol Diaz'])).not.toThrow();
    await Promise.all([alice, bob, carol].map((n) => n.core.stop()));
  });
});
