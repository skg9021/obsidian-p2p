import { LoroDoc } from 'loro-crdt';
import {
  BatchVerifier, Clock, DeviceIdentity, FORMAT_VERSION, InMemoryLocalStore, InMemoryObjectStore,
  KeyRing, Logger, META_QUARANTINE_KEY, MIN_READER_VERSION, MemoryDisk, Random, SecureStore,
  SyncCore, SyncNotice, createSyncCore, dataKey, decodeEnvelope, encodeEnvelope, generateVaultId,
  loadOrCreate, parseSeq, saveBucketCredential, sealPayload, updateKey,
} from '../../src/core/index';

const enc = new TextEncoder(), dec = new TextDecoder(), noop = () => undefined;
const ADDR = { endpoint: 'https://s3.sim.test', region: 'us-east-1', bucket: 'r2-members-sim' };
const CRED = { accessKeyId: 'AKIA-SIM-M4', secretAccessKey: 'SECRET-SIM-M4' };
const noopLog: Logger = { debug: noop, info: noop, warn: noop, error: noop };
const makeClock = (): Clock => { let t = 1_700_000_000_000; return { now: () => (t += 1), setTimeout: () => 0, clearTimeout: noop }; };
const makeSecure = (): SecureStore => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), delete: (k) => void m.delete(k) };
};
const makeRandom = (seed: number): Random => {
  let s = seed >>> 0;
  return { bytes: (n) => Uint8Array.from({ length: n }, () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 24) & 0xff) };
};
const readText = async (disk: MemoryDisk, p: string): Promise<string | null> => { const b = await disk.read(p); return b ? dec.decode(b) : null; };

interface SimNode {
  disk: MemoryDisk; localStore: InMemoryLocalStore; onlineRef: { online: boolean };
  notices: SyncNotice[]; identity: DeviceIdentity; core: SyncCore; restart(): Promise<void>;
}

function makeNode(vaultId: string, bucket: InMemoryObjectStore, clock: Clock, seed: number): SimNode {
  const disk = new MemoryDisk(clock), localStore = new InMemoryLocalStore(), secureStore = makeSecure();
  saveBucketCredential(secureStore, CRED);
  const identity = loadOrCreate(secureStore, makeRandom(seed)), onlineRef = { online: true }, notices: SyncNotice[] = [];
  const build = (): SyncCore => {
    const core = createSyncCore({
      vaultId, bucketAddress: ADDR,
      ports: {
        objectStore: bucket, localStore, disk, secureStore, clock, random: makeRandom(seed + 1000), logger: noopLog,
        platform: { isOnline: () => onlineRef.online, isWifiOrDesktop: () => true },
        editor: { ignoreNext: noop, isEditorOpen: () => true },
      },
    });
    core.notices$.subscribe((n) => notices.push(n));
    return core;
  };
  const node: SimNode = {
    disk, localStore, onlineRef, notices, identity, core: build(),
    async restart() { await node.core.stop(); node.core = build(); await node.core.start(); },
  };
  return node;
}

async function writeNote(node: SimNode, path: string, text: string, flush = false): Promise<boolean> {
  await node.disk.write(path, enc.encode(text));
  await node.core.onDiskChange(path);
  return flush ? (await node.core.flushNow()).uploaded : false;
}

function packBatch(
  vaultId: string, signer: DeviceIdentity, ring: KeyRing, seq: number,
  docId: string, partBytes: Uint8Array, createdAt: number, seed: number,
): Uint8Array {
  const key = dataKey(vaultId, 1, ring.secrets.find((s) => s.epoch === 1)!.secret);
  return encodeEnvelope(
    {
      kind: 'batch', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION,
      pluginVersion: '0.3.0', loroVersion: '1.21.1', encryption: 'data-key', epoch: 1,
      vaultId, deviceId: signer.deviceId, publicKey: signer.publicKey, seq, createdAt,
      parts: [{ docId, offset: 0, length: partBytes.length }],
    },
    (hdr) => sealPayload(key, partBytes, hdr, makeRandom(seed)),
    (b) => signer.sign(b),
  );
}

describe('M4 exit simulation: async invites, quarantine, impersonation/replay, and bucket encryption', () => {
  it('completes offline invite -> pending local edits -> approval -> convergence with zero plaintext leaks', async () => {
    const clock = makeClock(), bucket = new InMemoryObjectStore({ now: () => clock.now() });
    const vaultId = generateVaultId(makeRandom(1));
    const owner = makeNode(vaultId, bucket, clock, 10);
    await owner.core.members.createVault({ displayName: 'Alice Mercer', deviceName: 'Alice MacBook' });
    await owner.core.start();

    const ownerNote = 'Secret project alpha launch plan\n';
    expect(await writeNote(owner, 'Roadmap.md', ownerNote, true)).toBe(true);

    // 1. Owner creates invite QR and goes offline before invitee joins
    const invite = await owner.core.members.createInvite({ displayName: 'Bob Patel', role: 'editor' });
    owner.onlineRef.online = false;

    // 2. Invitee submits join request and edits locally while pending -> outbox pauses silently
    const bob = makeNode(vaultId, bucket, clock, 20);
    const submitted = await bob.core.members.submitJoinRequest(invite.qrPayload, 'Bob iPhone');
    await bob.core.start();
    expect((await bob.core.members.pendingJoinStatus())?.inviteId).toBe(invite.inviteId);
    expect(await bob.core.members.checkGrantOnce()).toBe('pending');

    const bobNote = 'Private draft while pending\nSecond edit before approval\n';
    await writeNote(bob, 'DraftNote.md', 'Private draft while pending\n');
    await writeNote(bob, 'DraftNote.md', bobNote);
    expect(await bob.core.outbox.count()).toBeGreaterThan(0);
    expect((await bob.core.flushNow()).uploaded).toBe(false);
    expect((await bucket.list(`${vaultId}/updates/${bob.core.deviceId}/`)).entries).toHaveLength(0);
    expect(bob.notices.some((n) => n.kind === 'upload-error')).toBe(false);

    // 3. Owner comes online, refreshes join requests, approves; invitee receives grant, catches up, uploads
    owner.onlineRef.online = true;
    const reqs = await owner.core.members.refreshJoinRequests();
    expect(reqs).toEqual([expect.objectContaining({
      inviteId: invite.inviteId, displayName: 'Bob Patel', deviceName: 'Bob iPhone',
      deviceId: bob.core.deviceId, fingerprint: submitted.fingerprint, role: 'editor',
    })]);
    await owner.core.members.approve(invite.inviteId);

    const grantSpy = jest.spyOn(bob.core.members, 'checkGrantOnce');
    await bob.core.onAppForeground();
    expect(grantSpy).toHaveBeenCalledTimes(1);
    expect(await grantSpy.mock.results[0].value).toBe('approved');
    expect([await bob.core.members.pendingJoinStatus(), await bob.core.outbox.count()]).toEqual([null, 0]);

    await bob.core.fetch('Roadmap.md');
    await owner.core.pollNow();
    expect([await readText(owner.disk, 'Roadmap.md'), await readText(bob.disk, 'Roadmap.md')]).toEqual([ownerNote, ownerNote]);
    expect([await readText(owner.disk, 'DraftNote.md'), await readText(bob.disk, 'DraftNote.md')]).toEqual([bobNote, bobNote]);

    // 5. Bucket contains zero plaintext leaks
    expect(() => bucket.plaintextScan([
      'Secret project alpha launch plan', 'Private draft while pending', 'Second edit before approval',
      'Roadmap.md', 'DraftNote.md', 'Alice Mercer', 'Alice MacBook', 'Bob Patel', 'Bob iPhone',
    ])).not.toThrow();
    await Promise.all([owner, bob].map((n) => n.core.stop()));
  });

  it('accepts quarantined batch after late add and quarantines forged signer, borrowed peer ID, and replay', async () => {
    const clock = makeClock(), bucket = new InMemoryObjectStore({ now: () => clock.now() });
    const vaultId = generateVaultId(makeRandom(2));
    const owner = makeNode(vaultId, bucket, clock, 30);
    await owner.core.members.createVault({ displayName: 'Alice Owner', deviceName: 'Alice Studio' });
    await owner.core.start();

    const baseText = 'Verified baseline note\n';
    await writeNote(owner, 'Shared.md', baseText, true);

    const join = async (seed: number, displayName: string, deviceName: string): Promise<SimNode> => {
      const inv = await owner.core.members.createInvite({ displayName, role: 'editor' });
      const dev = makeNode(vaultId, bucket, clock, seed);
      await dev.core.members.submitJoinRequest(inv.qrPayload, deviceName);
      await dev.core.start();
      await owner.core.members.approve(inv.inviteId);
      await dev.core.onAppForeground();
      return dev;
    };

    const bob = await join(40, 'Bob Editor', 'Bob Phone');
    await bob.core.fetch('Shared.md');
    await writeNote(bob, 'BobOk.md', 'Legitimate Bob note\n', true);
    await owner.core.pollNow();

    // 4a. Quarantine -> late add acceptance
    const prevLogs = new Set((await bucket.list(`${vaultId}/members/log/`)).entries.map((e) => e.key));
    const carol = await join(50, 'Carol Late', 'Carol Tablet');
    const carolAddKey = (await bucket.list(`${vaultId}/members/log/`)).entries.map((e) => e.key).find((k) => !prevLogs.has(k))!;
    await writeNote(carol, 'CarolLate.md', 'Carol late-added note\n', true);
    const carolKey = updateKey(vaultId, carol.core.deviceId, 1);

    bucket.simulateHide(carolAddKey);
    await bob.localStore.put('meta', META_QUARANTINE_KEY, [
      { key: carolKey, deviceId: carol.core.deviceId, seq: 1, reason: 'unknown-device', firstSeenAt: clock.now() },
    ]);
    await bob.restart();
    await bob.core.retryQuarantine();
    expect(bob.core.quarantine$.get().map((e) => [e.key, e.reason])).toEqual([[carolKey, 'unknown-device']]);
    expect(await readText(bob.disk, 'CarolLate.md')).toBeNull();

    bucket.simulateRestore(carolAddKey);
    await bob.core.pollNow();
    expect(bob.core.quarantine$.get()).toHaveLength(0);
    expect(await readText(bob.disk, 'CarolLate.md')).toBe('Carol late-added note\n');

    // 4b. Forged/unknown signer, borrowed peer ID, and replayed batch are quarantined and never applied
    const ring = owner.core.members.getKeyRing()!, sharedDocId = owner.core.getView().entries.get('Shared.md')!.docId;
    const eve = loadOrCreate(makeSecure(), makeRandom(99));
    const notePart = (peer: bigint, text: string): Uint8Array => {
      const d = new LoroDoc(); d.setPeerId(peer); d.getText('text').insert(0, text); d.commit();
      return d.export({ mode: 'update' });
    };

    const eveOwnWire = packBatch(vaultId, eve, ring, 1, sharedDocId, notePart(eve.mainPeer, 'EVE OWN'), clock.now(), 701);
    await bucket.put(updateKey(vaultId, eve.deviceId, 1), eveOwnWire);
    const verifier = new BatchVerifier({ logger: noopLog, clock });
    expect(verifier.verify(
      decodeEnvelope(eveOwnWire),
      { expectedVaultId: vaultId, expectedDeviceId: eve.deviceId, expectedSeq: 1 },
      owner.core.members.state()!, {}, ring,
    )).toEqual({ status: 'quarantine', reason: 'unknown-device' });

    const bobSeq = Math.max(...(await bucket.list(`${vaultId}/updates/${bob.core.deviceId}/`)).entries.map((e) => parseSeq(e.key)));
    const forgedKey = updateKey(vaultId, bob.core.deviceId, bobSeq + 1);
    const borrowedKey = updateKey(vaultId, bob.core.deviceId, bobSeq + 2);
    const replayKey = updateKey(vaultId, bob.core.deviceId, bobSeq + 3);
    await bucket.put(forgedKey, packBatch(vaultId, eve, ring, bobSeq + 1, sharedDocId, notePart(eve.mainPeer, 'FORGED'), clock.now(), 702));
    await bucket.put(borrowedKey, packBatch(vaultId, bob.identity, ring, bobSeq + 2, sharedDocId, notePart(BigInt(owner.core.peerId), 'BORROWED'), clock.now(), 703));
    await bucket.put(replayKey, (await bucket.get(updateKey(vaultId, bob.core.deviceId, 1)))!);

    await owner.core.pollNow();
    expect(owner.core.quarantine$.get().map((e) => [e.key, e.reason])).toEqual([
      [forgedKey, 'bad-signature'], [borrowedKey, 'foreign-peer'], [replayKey, 'bad-signature'],
    ]);
    expect(await readText(owner.disk, 'Shared.md')).toBe(baseText);
    expect(() => bucket.plaintextScan([
      'Verified baseline note', 'Carol late-added note', 'Legitimate Bob note',
      'Shared.md', 'CarolLate.md', 'Alice Owner', 'Bob Editor', 'Carol Late', 'Alice Studio', 'Bob Phone', 'Carol Tablet',
    ])).not.toThrow();
    await Promise.all([owner, bob, carol].map((n) => n.core.stop()));
  });
});
