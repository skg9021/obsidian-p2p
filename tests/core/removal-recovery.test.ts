import { Clock, ObjectStore, Random, SecureStore } from '../../src/core/ports';
import { loadOrCreate } from '../../src/core/sync/device-identity';
import { decodeEnvelope, secretKeyRingKey, updateKey } from '../../src/core/sync/envelope';
import { listAllKeys } from '../../src/core/sync/store-utils';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';
import {
  RECOVERY_RECIPIENT_ID, createEpoch, createRecoveryKey, dataKey, fetchLatestKeyRing,
  loadKeyRing, openPayload, saveBucketCredential, sealPayload,
} from '../../src/core/members/crypto';
import {
  META_GENESIS_HASH_KEY, META_MEMBER_LOG_KEY, MemberRole, MemberState,
  decodeMemberEntry, needsNewEpoch,
} from '../../src/core/members/log';
import { createMemberService } from '../../src/core/members/service';

const VAULT_ID = 'vault-s7a-test', ADDR = { endpoint: 'https://s3.example.test', region: 'us-east-1', bucket: 'test-bkt' };
const CRED = { accessKeyId: 'AKIA-TEST', secretAccessKey: 'SECRET-TEST' }, enc = new TextEncoder();
const makeRandom = (seed = 1): Random => { let n = seed; return { bytes: (len) => Uint8Array.from({ length: len }, () => (n++ * 73 + 19) & 0xff) }; };
const makeSecure = (): SecureStore => { const m = new Map<string, string>(); return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), delete: (k) => void m.delete(k) }; };

function makePeer(objectStore: ObjectStore, seed: number, nowRef: { now: number }) {
  const random = makeRandom(seed), clock: Clock = { now: () => nowRef.now, setTimeout: (fn) => fn, clearTimeout: () => undefined };
  const localStore = new InMemoryLocalStore(), secureStore = makeSecure();
  saveBucketCredential(secureStore, CRED);
  const identity = loadOrCreate(secureStore, random);
  let heartbeats = 0;
  const service = createMemberService({
    vaultId: VAULT_ID, objectStore, localStore, secureStore, identity, random, clock, bucketAddress: ADDR,
    onHeartbeat: async () => { heartbeats += 1; },
  });
  return { random, localStore, secureStore, identity, service, getHeartbeats: () => heartbeats };
}
type Peer = ReturnType<typeof makePeer>;

async function joinPeer(owner: Peer, target: Peer, displayName: string, deviceName: string, role: MemberRole, personId?: string): Promise<string> {
  const inv = await owner.service.createInvite({ displayName, role, ...(personId ? { personId } : {}) });
  await target.service.submitJoinRequest(inv.qrPayload, deviceName);
  await owner.service.approve(inv.inviteId);
  expect(await target.service.checkGrantOnce()).toBe('approved');
  return owner.service.state()!.knownDevices.get(target.identity.deviceId)!.personId;
}

function spyStore(inner: InMemoryObjectStore): { store: ObjectStore; ops: string[] } {
  const ops: string[] = [];
  return {
    ops,
    store: {
      get: (k) => inner.get(k), head: (k) => inner.head(k), delete: (ks) => inner.delete(ks), getBucketMetadata: (p) => inner.getBucketMetadata(p),
      list: async (p, o) => { ops.push(`list:${p}`); return inner.list(p, o); },
      put: async (k, b, o) => { ops.push(`put:${k}`); return inner.put(k, b, o); },
    },
  };
}

describe('members/service removal & re-epoch (§10, Item 24)', () => {
  it('lists cutoff before remove, writes remove under epoch n and secret-epoch under n+1, seals only active + recovery, and emits heartbeat', async () => {
    const nowRef = { now: 1_700_000_000_000 }, backing = new InMemoryObjectStore({ now: () => nowRef.now }), { store, ops } = spyStore(backing);
    const recovery = createRecoveryKey(makeRandom(900));
    const alice = makePeer(store, 10, nowRef), bob = makePeer(backing, 20, nowRef), carol = makePeer(backing, 30, nowRef);
    await alice.service.createVault({ displayName: 'Alice Owner', deviceName: 'Alice Mac', recoveryPublicKey: recovery.publicKey });
    const bobPersonId = await joinPeer(alice, bob, 'Bob Editor', 'Bob Phone', 'editor');
    await joinPeer(alice, carol, 'Carol Editor', 'Carol Laptop', 'editor');
    await backing.put(updateKey(VAULT_ID, bob.identity.deviceId, 2), new Uint8Array([1]));
    await backing.put(updateKey(VAULT_ID, bob.identity.deviceId, 5), new Uint8Array([2]));
    await backing.put(`${VAULT_ID}/updates/${bob.identity.deviceId}/junk`, new Uint8Array([3]));

    const emissions: Array<MemberState | null> = [];
    alice.service.members$.subscribe((s) => emissions.push(s));
    const hbBefore = alice.getHeartbeats();
    ops.length = 0;

    await alice.service.removeMember({ personId: bobPersonId });

    const listIdx = ops.findIndex((o) => o === `list:${VAULT_ID}/updates/${bob.identity.deviceId}/`);
    const logPuts = ops.map((o, i) => ({ o, i })).filter((x) => x.o.startsWith(`put:${VAULT_ID}/members/log/`));
    const ringPuts = ops.map((o, i) => ({ o, i })).filter((x) => x.o.startsWith(`put:${VAULT_ID}/keys/secret/000000000002/`));
    expect([logPuts.length, ringPuts.length]).toEqual([2, 3]);
    expect(listIdx).toBeGreaterThanOrEqual(0);
    expect(listIdx).toBeLessThan(logPuts[0].i);
    expect(Math.min(...ringPuts.map((r) => r.i))).toBeGreaterThan(logPuts[0].i);
    expect(Math.max(...ringPuts.map((r) => r.i))).toBeLessThan(logPuts[1].i);

    const removeEnv = decodeEnvelope((await backing.get(logPuts[0].o.slice(4)))!);
    const epochEnv = decodeEnvelope((await backing.get(logPuts[1].o.slice(4)))!);
    expect([removeEnv.header.epoch, epochEnv.header.epoch]).toEqual([1, 2]);
    const openedRm = openPayload(bob.service.getKeyRing()!, 1, removeEnv.payload, removeEnv.headerBytes);
    expect(openedRm.ok && decodeMemberEntry(openedRm.plaintext)?.op).toEqual({
      type: 'remove', target: { personId: bobPersonId }, cutoffs: { [bob.identity.deviceId]: 5 },
    });
    expect(openPayload(bob.service.getKeyRing()!, 2, epochEnv.payload, epochEnv.headerBytes)).toEqual({ ok: false, reason: 'no-key' });
    expect((await listAllKeys(backing, `${VAULT_ID}/keys/secret/000000000002/`)).sort()).toEqual([
      secretKeyRingKey(VAULT_ID, 2, alice.identity.deviceId),
      secretKeyRingKey(VAULT_ID, 2, carol.identity.deviceId),
      secretKeyRingKey(VAULT_ID, 2, RECOVERY_RECIPIENT_ID),
    ].sort());

    expect([alice.getHeartbeats(), alice.service.getKeyRing()?.secrets.map((s) => s.epoch), emissions.length, alice.service.state()?.epoch.n, needsNewEpoch(alice.service.state()!)]).toEqual([hbBefore + 1, [1, 2], 2, 2, false]);
    expect(alice.service.state()?.removed[bob.identity.deviceId]).toEqual({ cutoff: 5, removalEpoch: 1 });

    await carol.service.refreshMemberLog();
    await bob.service.refreshMemberLog();
    expect([carol.service.state()?.epoch.n, carol.service.getKeyRing()?.secrets.map((s) => s.epoch)]).toEqual([2, [1, 2]]);
    expect([bob.service.state()?.activeDevices.has(bob.identity.deviceId), bob.service.getKeyRing()?.secrets.map((s) => s.epoch)]).toEqual([false, [1]]);
    const ep2Ct = sealPayload(dataKey(VAULT_ID, 2, alice.service.getKeyRing()!.secrets[1].secret), enc.encode('secret-2'), enc.encode('aad'), alice.random);
    expect(openPayload(carol.service.getKeyRing()!, 2, ep2Ct, enc.encode('aad'))).toEqual({ ok: true, plaintext: enc.encode('secret-2') });
    expect(openPayload(bob.service.getKeyRing()!, 2, ep2Ct, enc.encode('aad'))).toEqual({ ok: false, reason: 'no-key' });
    await expect(carol.service.removeMember({ deviceId: alice.identity.deviceId })).rejects.toThrow(/owner/i);
    await expect(alice.service.removeMember({ deviceId: bob.identity.deviceId })).rejects.toThrow(/not an active member/i);
    expect(() => backing.plaintextScan(['Alice Owner', 'Bob Editor', 'Carol Editor'])).not.toThrow();
  });

  it('keeps person other devices active on single-device removal and enforces last-owner guard without recovery key', async () => {
    const nowRef = { now: 1_700_000_000_000 }, store = new InMemoryObjectStore({ now: () => nowRef.now });
    const alice1 = makePeer(store, 40, nowRef), alice2 = makePeer(store, 41, nowRef), bobPhone = makePeer(store, 42, nowRef), bobLaptop = makePeer(store, 43, nowRef);
    await alice1.service.createVault({ displayName: 'Alice', deviceName: 'Alice Desktop' });
    const alicePid = alice1.service.state()!.knownDevices.get(alice1.identity.deviceId)!.personId;

    await expect(alice1.service.removeMember({ deviceId: alice1.identity.deviceId })).rejects.toThrow(/last owner/i);
    await expect(alice1.service.removeMember({ personId: alicePid })).rejects.toThrow(/last owner/i);

    const bobPid = await joinPeer(alice1, bobPhone, 'Bob', 'Bob Phone', 'editor');
    await joinPeer(alice1, bobLaptop, 'Bob', 'Bob Laptop', 'editor', bobPid);
    await joinPeer(alice1, alice2, 'Alice', 'Alice iPhone', 'owner', alicePid);

    await expect(alice1.service.removeMember({ personId: alicePid })).rejects.toThrow(/last owner/i);
    await alice1.service.removeMember({ deviceId: bobPhone.identity.deviceId });

    expect([alice1.service.state()?.removed[bobPhone.identity.deviceId], alice1.service.state()?.activeDevices.has(bobLaptop.identity.deviceId)]).toEqual([{ cutoff: 0, removalEpoch: 1 }, true]);
    expect([await store.get(secretKeyRingKey(VAULT_ID, 2, bobPhone.identity.deviceId)), Boolean(await store.get(secretKeyRingKey(VAULT_ID, 2, bobLaptop.identity.deviceId)))]).toEqual([null, true]);
    await bobLaptop.service.refreshMemberLog();
    expect([bobLaptop.service.state()?.activeDevices.has(bobLaptop.identity.deviceId), bobLaptop.service.getKeyRing()?.secrets.map((s) => s.epoch)]).toEqual([true, [1, 2]]);

    await alice1.service.removeMember({ deviceId: alice2.identity.deviceId });
    await expect(alice1.service.removeMember({ deviceId: alice1.identity.deviceId })).rejects.toThrow(/last owner/i);

    // With recovery key present, removing the sole remaining owner device is allowed
    const storeRec = new InMemoryObjectStore({ now: () => nowRef.now }), rec = createRecoveryKey(makeRandom(55));
    const solo = makePeer(storeRec, 44, nowRef), ed = makePeer(storeRec, 45, nowRef);
    await solo.service.createVault({ displayName: 'Solo', deviceName: 'Solo Mac', recoveryPublicKey: rec.publicKey });
    await joinPeer(solo, ed, 'Ed', 'Ed Box', 'editor');
    await solo.service.removeMember({ deviceId: solo.identity.deviceId });
    expect([solo.service.state()?.activeDevices.has(solo.identity.deviceId), solo.service.state()?.epoch.n, solo.service.getKeyRing()?.secrets.map((s) => s.epoch)]).toEqual([false, 2, [1]]);
    expect([await storeRec.get(secretKeyRingKey(VAULT_ID, 2, solo.identity.deviceId)), Boolean(await storeRec.get(secretKeyRingKey(VAULT_ID, 2, RECOVERY_RECIPIENT_ID)))]).toEqual([null, true]);
  });

  it('converges concurrent removals and concurrent add+remove via reepochIfNeeded', async () => {
    const nowRef = { now: 1_700_000_000_000 }, store = new InMemoryObjectStore({ now: () => nowRef.now });
    const o1 = makePeer(store, 60, nowRef), o2 = makePeer(store, 61, nowRef), bob = makePeer(store, 62, nowRef), carol = makePeer(store, 63, nowRef);
    await o1.service.createVault({ displayName: 'O1', deviceName: 'O1 Mac' });
    await joinPeer(o1, o2, 'O2', 'O2 Mac', 'owner');
    await joinPeer(o1, bob, 'Bob', 'Bob Phone', 'editor');
    await joinPeer(o1, carol, 'Carol', 'Carol Phone', 'editor');
    await o2.service.refreshMemberLog();

    await o1.service.removeMember({ deviceId: bob.identity.deviceId });
    await o2.service.removeMember({ deviceId: carol.identity.deviceId });

    await o1.service.refreshMemberLog();
    expect(needsNewEpoch(o1.service.state()!)).toBe(true);
    const hbBefore = o1.getHeartbeats();
    await o1.service.reepochIfNeeded();
    await o2.service.refreshMemberLog();
    const expectedOwners = [o1.identity.deviceId, o2.identity.deviceId].sort();
    expect([o1.getHeartbeats(), o1.service.state()?.epoch.n, o2.service.state()?.epoch.n, needsNewEpoch(o1.service.state()!), needsNewEpoch(o2.service.state()!)]).toEqual([hbBefore + 1, 3, 3, false, false]);
    expect([[...o1.service.state()!.epoch.recipients].sort(), [...o2.service.state()!.epoch.recipients].sort()]).toEqual([expectedOwners, expectedOwners]);
    expect([await store.get(secretKeyRingKey(VAULT_ID, 3, bob.identity.deviceId)), await store.get(secretKeyRingKey(VAULT_ID, 3, carol.identity.deviceId))]).toEqual([null, null]);
    await o1.service.reepochIfNeeded();
    expect([o1.getHeartbeats(), o1.service.state()?.epoch.n]).toEqual([hbBefore + 1, 3]);

    // Concurrent add + remove race: O1 approves Dan while O2 removes Dave
    const dave = makePeer(store, 64, nowRef), dan = makePeer(store, 65, nowRef);
    await joinPeer(o1, dave, 'Dave', 'Dave PC', 'editor');
    await o2.service.refreshMemberLog();
    const danInv = await o1.service.createInvite({ displayName: 'Dan', role: 'editor' });
    await dan.service.submitJoinRequest(danInv.qrPayload, 'Dan Phone');
    await o1.service.approve(danInv.inviteId);
    await o2.service.removeMember({ deviceId: dave.identity.deviceId });

    await o1.service.refreshMemberLog();
    expect(needsNewEpoch(o1.service.state()!)).toBe(true);
    await o1.service.reepochIfNeeded();
    await o2.service.refreshMemberLog();
    expect(await dan.service.checkGrantOnce()).toBe('approved');
    await dan.service.refreshMemberLog();
    const ep = o1.service.state()!.epoch.n, expectedRace = [o1.identity.deviceId, o2.identity.deviceId, dan.identity.deviceId].sort();
    expect([[...o1.service.state()!.epoch.recipients].sort(), [...o2.service.state()!.epoch.recipients].sort(), [...dan.service.state()!.epoch.recipients].sort()]).toEqual([expectedRace, expectedRace, expectedRace]);
    expect([needsNewEpoch(o1.service.state()!), needsNewEpoch(o2.service.state()!), needsNewEpoch(dan.service.state()!), dan.service.getKeyRing()?.secrets.some((s) => s.epoch === ep)]).toEqual([false, false, false, true]);
    expect(await store.get(secretKeyRingKey(VAULT_ID, ep, dave.identity.deviceId))).toBeNull();
    const danHb = dan.getHeartbeats();
    await dan.service.reepochIfNeeded();
    expect(dan.getHeartbeats()).toBe(danHb);
  });
});

describe('members/service recoverOwner (§11, Item 24)', () => {
  it('rejects and never caches key ring if signer is not an owner or code/genesis invalid', async () => {
    const nowRef = { now: 1_700_000_000_000 }, store = new InMemoryObjectStore({ now: () => nowRef.now }), rec = createRecoveryKey(makeRandom(700));
    const alice = makePeer(store, 70, nowRef), bob = makePeer(store, 71, nowRef);
    const { genesisHash } = await alice.service.createVault({ displayName: 'Alice', deviceName: 'Alice Mac', recoveryPublicKey: rec.publicKey });
    await joinPeer(alice, bob, 'Bob', 'Bob Phone', 'editor');

    const forged = [...bob.service.getKeyRing()!.secrets, { epoch: 99, secret: new Uint8Array(32).fill(0xee) }];
    await createEpoch(store, bob.identity, VAULT_ID, 99, forged, [], rec.publicKey, { random: bob.random });

    const fresh = makePeer(store, 72, nowRef);
    await expect(fresh.service.recoverOwner({ code: 'INVALID-CODE', displayName: 'New', deviceName: 'NewMac' })).rejects.toThrow(/recovery code/i);
    await expect(fresh.service.recoverOwner({ code: rec.code, displayName: 'New', deviceName: 'NewMac' })).rejects.toThrow(/genesisHash/i);
    await fresh.localStore.put('meta', META_GENESIS_HASH_KEY, genesisHash);
    await expect(fresh.service.recoverOwner({ code: rec.code, displayName: 'New', deviceName: 'NewMac' })).rejects.toThrow(/owner/i);
    expect([loadKeyRing(fresh.secureStore), fresh.service.getKeyRing(), fresh.service.state(), await fresh.localStore.get('meta', META_MEMBER_LOG_KEY)]).toEqual([null, null, null, undefined]);

    await store.delete([secretKeyRingKey(VAULT_ID, 99, RECOVERY_RECIPIENT_ID)]);
    const wrongGen = makePeer(store, 73, nowRef);
    await wrongGen.localStore.put('meta', META_GENESIS_HASH_KEY, 'f'.repeat(64));
    await expect(wrongGen.service.recoverOwner({ code: rec.code, displayName: 'New', deviceName: 'NewMac' })).rejects.toThrow(/owner/i);
    expect(loadKeyRing(wrongGen.secureStore)).toBeNull();
  });

  it('recovers owner access with valid recovery code, seals ring to self, emits heartbeat, and enables encrypt/decrypt', async () => {
    const nowRef = { now: 1_700_000_000_000 }, store = new InMemoryObjectStore({ now: () => nowRef.now }), rec = createRecoveryKey(makeRandom(800));
    const alice = makePeer(store, 80, nowRef), bob = makePeer(store, 81, nowRef), carol = makePeer(store, 82, nowRef);
    const { genesisHash } = await alice.service.createVault({ displayName: 'Alice Original', deviceName: 'Lost MacBook', recoveryPublicKey: rec.publicKey });
    await joinPeer(alice, bob, 'Bob Editor', 'Bob Phone', 'editor');
    await joinPeer(alice, carol, 'Carol Temp', 'Carol Tablet', 'editor');
    await alice.service.removeMember({ deviceId: carol.identity.deviceId });
    await bob.service.refreshMemberLog();

    const recovered = makePeer(store, 83, nowRef), seen: Array<MemberState | null> = [];
    await recovered.localStore.put('meta', META_GENESIS_HASH_KEY, genesisHash);
    recovered.service.members$.subscribe((s) => seen.push(s));

    await recovered.service.recoverOwner({ code: rec.code.toLowerCase(), displayName: 'Alice Recovered', deviceName: 'New ThinkPad' });

    const st = recovered.service.state()!;
    expect([st.epoch.n, st.owners.has(recovered.identity.deviceId), st.activeDevices.has(recovered.identity.deviceId), recovered.getHeartbeats(), seen.length]).toEqual([2, true, true, 1, 2]);
    expect([recovered.service.getKeyRing()?.secrets.map((s) => s.epoch), loadKeyRing(recovered.secureStore)]).toEqual([[1, 2], recovered.service.getKeyRing()]);
    expect(await fetchLatestKeyRing(store, VAULT_ID, recovered.identity.deviceId, recovered.identity.x25519PrivateKey())).toEqual({
      keyRing: recovered.service.getKeyRing(), signerDeviceId: recovered.identity.deviceId,
    });
    expect(st.persons.get(st.knownDevices.get(recovered.identity.deviceId)!.personId)).toMatchObject({ displayName: 'Alice Recovered', role: 'owner' });

    await bob.service.refreshMemberLog();
    expect([bob.service.state()?.owners.has(recovered.identity.deviceId), bob.service.state()?.activeDevices.has(recovered.identity.deviceId)]).toEqual([true, true]);

    const ct1 = sealPayload(dataKey(VAULT_ID, 1, alice.service.getKeyRing()!.secrets[0].secret), enc.encode('old-note'), enc.encode('hdr1'), alice.random);
    const ct2 = sealPayload(dataKey(VAULT_ID, 2, recovered.service.getKeyRing()!.secrets[1].secret), enc.encode('new-note'), enc.encode('hdr2'), recovered.random);
    expect(openPayload(recovered.service.getKeyRing()!, 1, ct1, enc.encode('hdr1'))).toEqual({ ok: true, plaintext: enc.encode('old-note') });
    expect(openPayload(bob.service.getKeyRing()!, 2, ct2, enc.encode('hdr2'))).toEqual({ ok: true, plaintext: enc.encode('new-note') });
    expect(() => store.plaintextScan(['Alice Original', 'Alice Recovered', 'New ThinkPad', 'Bob Editor'])).not.toThrow();
  });
});
