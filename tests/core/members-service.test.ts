import { encode as msgpackEncode } from '@msgpack/msgpack';
import { ed25519 } from '@noble/curves/ed25519';
import { Clock, Random, SecureStore } from '../../src/core/ports';
import { DeviceIdentity, loadOrCreate } from '../../src/core/sync/device-identity';
import {
  FORMAT_VERSION, MIN_READER_VERSION, decodeEnvelope, encodeEnvelope, grantKey, inviteKey,
  joinRequestKey, memberLogKey, secretKeyRingKey, vaultJsonKey, verifyEnvelope,
} from '../../src/core/sync/envelope';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';
import {
  RECOVERY_RECIPIENT_ID, SECURE_KEY_BUCKET_CREDENTIAL, createEpoch, createRecoveryKey, dataKey,
  encodeKeyRing, fetchLatestKeyRing, loadKeyRing, saveBucketCredential, seal, sealAad, sealPayload,
} from '../../src/core/members/crypto';
import {
  META_GENESIS_HASH_KEY, MemberLogStore, MemberState, encodeEntry,
} from '../../src/core/members/log';
import {
  INVITE_TTL_MS, META_DISMISSED_INVITES_KEY, META_PENDING_JOIN_KEY, PendingJoinRequest,
  VaultMetadataJson, createMemberService, decodeQrPayload, encodeQrPayload,
} from '../../src/core/members/service';

const VAULT_ID = 'vault-s3f-test';
const textDecoder = new TextDecoder();

const makeRandom = (seed = 1): Random => {
  let n = seed;
  return { bytes: (len) => Uint8Array.from({ length: len }, () => (n++ * 73 + 19) & 0xff) };
};

const makeSecureStore = (): SecureStore => {
  const map = new Map<string, string>();
  return { get: (k) => map.get(k) ?? null, set: (k, v) => void map.set(k, v), delete: (k) => void map.delete(k) };
};

const makeClock = (nowMs = 1_700_000_000_000): Clock => ({
  now: () => nowMs,
  setTimeout: (fn) => fn,
  clearTimeout: () => undefined,
});

function makeFixture(seed = 1, nowMs = 1_700_000_000_000) {
  const random = makeRandom(seed);
  const clock = makeClock(nowMs);
  const objectStore = new InMemoryObjectStore({ now: () => clock.now() });
  const localStore = new InMemoryLocalStore();
  const secureStore = makeSecureStore();
  const identity = loadOrCreate(secureStore, random);
  const memberLog = new MemberLogStore({
    vaultId: VAULT_ID, objectStore, localStore, secureStore,
    recipientId: identity.deviceId, x25519PrivateKey: () => identity.x25519PrivateKey(),
    pluginVersion: '0.2.0', loroVersion: '1.21.1', clock, random,
  });
  const service = createMemberService({
    vaultId: VAULT_ID, objectStore, localStore, secureStore, identity, random, clock,
    pluginVersion: '0.2.0', loroVersion: '1.21.1',
    bucketAddress: { endpoint: 'https://s3.example.test', region: 'us-east-1', bucket: 'test-bkt' },
    memberLog,
  });
  return { random, clock, objectStore, localStore, secureStore, identity, memberLog, service };
}

describe('members/service (vault creation foundation)', () => {
  it('createVault without recoveryPublicKey writes vault.json, epoch 1 ring, genesis entry, pins genesisHash, and updates members$', async () => {
    const { objectStore, localStore, secureStore, identity, service } = makeFixture(7, 1_700_000_012_345);
    const seenStates: Array<MemberState | null> = [];
    const seenRequests: PendingJoinRequest[][] = [];
    const unsub = service.members$.subscribe((s) => seenStates.push(s));
    const unsubReq = service.joinRequests$.subscribe((r) => seenRequests.push(r));

    expect([service.state(), service.getKeyRing(), service.heads(), seenRequests]).toEqual([null, null, [], [[]]]);

    const { genesisHash } = await service.createVault({
      displayName: 'Alice Example',
      deviceName: 'Alice MacBook Pro',
    });

    expect(genesisHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await localStore.get<string>('meta', META_GENESIS_HASH_KEY)).toBe(genesisHash);

    const parsedVaultJson = JSON.parse(
      textDecoder.decode((await objectStore.get(vaultJsonKey(VAULT_ID)))!),
    ) as VaultMetadataJson;
    expect(parsedVaultJson).toEqual({
      formatVersion: FORMAT_VERSION, vaultId: VAULT_ID, createdAt: 1_700_000_012_345, genesisHash,
    });

    const devRing = await objectStore.get(secretKeyRingKey(VAULT_ID, 1, identity.deviceId));
    expect(devRing).not.toBeNull();
    expect(verifyEnvelope(decodeEnvelope(devRing!), { expectedKind: 'sealed-key', expectedVaultId: VAULT_ID })).toBe('ok');
    expect(await objectStore.get(secretKeyRingKey(VAULT_ID, 1, RECOVERY_RECIPIENT_ID))).toBeNull();

    const ring = service.getKeyRing();
    expect(ring?.vaultId).toBe(VAULT_ID);
    expect(ring?.secrets).toHaveLength(1);
    expect([ring?.secrets[0].epoch, ring?.secrets[0].secret.length]).toEqual([1, 32]);
    expect(loadKeyRing(secureStore)).toEqual(ring);
    expect(await fetchLatestKeyRing(objectStore, VAULT_ID, identity.deviceId, identity.x25519PrivateKey())).toEqual({
      keyRing: ring, signerDeviceId: identity.deviceId,
    });

    const st = service.state()!;
    expect([st.genesisHash, st.recoveryPublicKey, st.epoch]).toEqual([
      genesisHash, undefined, { n: 1, recipients: [identity.deviceId], entryHash: genesisHash },
    ]);
    expect([Array.from(st.owners), Array.from(st.activeDevices)]).toEqual([[identity.deviceId], [identity.deviceId]]);
    const dev = st.knownDevices.get(identity.deviceId)!;
    expect(dev.deviceName).toBe('Alice MacBook Pro');
    expect(st.persons.get(dev.personId)).toMatchObject({ displayName: 'Alice Example', role: 'owner' });
    expect([seenStates, service.heads(), service.missingHeads([genesisHash, 'absent'])]).toEqual([
      [null, st], [genesisHash], ['absent'],
    ]);
    expect(() => objectStore.plaintextScan(['Alice Example', 'Alice MacBook Pro'])).not.toThrow();
    unsub();
    unsubReq();
  });

  it('createVault with recoveryPublicKey seals epoch 1 ring to recovery recipient and keeps bucket plaintext-free', async () => {
    const { random, objectStore, identity, service } = makeFixture(21);
    const recovery = createRecoveryKey(random);

    const { genesisHash } = await service.createVault({
      displayName: 'Owner Carol',
      deviceName: 'Carol Linux Box',
      recoveryPublicKey: recovery.publicKey,
    });

    expect(await objectStore.get(secretKeyRingKey(VAULT_ID, 1, RECOVERY_RECIPIENT_ID))).not.toBeNull();
    const fetchedRec = await fetchLatestKeyRing(
      objectStore, VAULT_ID, RECOVERY_RECIPIENT_ID, ed25519.utils.toMontgomerySecret(recovery.seed),
    );
    expect(fetchedRec).toEqual({ keyRing: service.getKeyRing(), signerDeviceId: identity.deviceId });
    expect([service.state()?.genesisHash, service.state()?.recoveryPublicKey]).toEqual([genesisHash, recovery.publicKey]);
    expect(() => objectStore.plaintextScan(['Owner Carol', 'Carol Linux Box'])).not.toThrow();
  });

  it('refreshMemberLog and load hydrate state, track changes, rotate key ring, and surface invalid entries', async () => {
    const { random, clock, objectStore, localStore, secureStore, identity, service } = makeFixture(35);
    const { genesisHash } = await service.createVault({ displayName: 'Alice', deviceName: 'Desktop' });

    expect(await service.refreshMemberLog()).toEqual({ state: service.state(), changed: false, invalid: [] });

    // Offline load() hydrates members$ from LocalStore without touching ObjectStore
    const offlineSvc = createMemberService({
      vaultId: VAULT_ID, objectStore, localStore, secureStore, identity, random, clock,
    });
    objectStore.failNext('list', 1, 503);
    expect((await offlineSvc.load())?.genesisHash).toBe(genesisHash);
    expect(offlineSvc.state()?.genesisHash).toBe(genesisHash);
    await expect(objectStore.list(`${VAULT_ID}/`)).rejects.toThrow();

    // Restarted service using default internal MemberLogStore
    const restarted = createMemberService({
      vaultId: VAULT_ID, objectStore, localStore, secureStore, identity, random, clock,
    });
    expect([restarted.state(), restarted.getKeyRing()?.secrets.map((s) => s.epoch)]).toEqual([null, [1]]);

    const emissions: Array<MemberState | null> = [];
    restarted.members$.subscribe((s) => emissions.push(s));
    expect((await restarted.refreshMemberLog()).changed).toBe(true);
    expect((await restarted.refreshMemberLog()).changed).toBe(false);
    expect(emissions).toHaveLength(2);

    // Remote add + epoch 2 rotation + an invalid entry
    const bobId: DeviceIdentity = loadOrCreate(makeSecureStore(), makeRandom(99));
    const ring1 = restarted.getKeyRing()!;
    const addEntry = encodeEntry(
      {
        type: 'add',
        person: { personId: 'person-bob-000000000000000', displayName: 'Bob Collaborator', role: 'editor' },
        device: { deviceId: bobId.deviceId, publicKey: bobId.publicKey, deviceName: 'Bob Phone' },
      },
      [{ hash: genesisHash, seq: 0 }],
      identity, ring1, 1, VAULT_ID, '0.2.0', '1.21.1', clock.now() + 1000, random,
    );
    await objectStore.put(addEntry.key, addEntry.bytes);

    const ring2 = { vaultId: VAULT_ID, secrets: [...ring1.secrets, { epoch: 2, secret: new Uint8Array(32).fill(0x5a) }] };
    const ep2Op = await createEpoch(
      objectStore, identity, VAULT_ID, 2, ring2.secrets,
      [{ deviceId: identity.deviceId, publicKey: identity.publicKey }, { deviceId: bobId.deviceId, publicKey: bobId.publicKey }],
      undefined, { random },
    );
    const ep2Entry = encodeEntry(
      ep2Op, [{ hash: addEntry.hash, seq: 1 }], identity, ring2, 2, VAULT_ID, '0.2.0', '1.21.1', clock.now() + 2000, random,
    );
    await objectStore.put(ep2Entry.key, ep2Entry.bytes);
    await objectStore.put(memberLogKey(VAULT_ID, 2, 'aaaaaaaaaaaaaaaa'), ep2Entry.bytes);

    const afterRemote = await restarted.refreshMemberLog();
    expect([afterRemote.changed, afterRemote.state?.epoch.n, afterRemote.state?.activeDevices.has(bobId.deviceId)]).toEqual([
      true, 2, true,
    ]);
    expect(afterRemote.invalid).toEqual([{ hash: ep2Entry.hash, reason: 'key-hash-mismatch' }]);
    expect([restarted.getKeyRing()?.secrets.map((s) => s.epoch), restarted.heads(), restarted.missingHeads([ep2Entry.hash, 'x'])]).toEqual([
      [1, 2], [ep2Entry.hash], ['x'],
    ]);
    expect(emissions).toHaveLength(3);
    expect(() => objectStore.plaintextScan(['Alice', 'Desktop', 'Bob Collaborator', 'Bob Phone'])).not.toThrow();
  });

  it('validates createVault inputs and rejects duplicate or pre-existing vaults cleanly', async () => {
    const { objectStore, localStore, secureStore, service } = makeFixture(55);

    await expect(service.createVault({ displayName: '   ', deviceName: 'Mac' })).rejects.toThrow(RangeError);
    await expect(service.createVault({ displayName: 'Alice', deviceName: '' })).rejects.toThrow(RangeError);
    await expect(
      service.createVault({ displayName: 'Alice', deviceName: 'Mac', recoveryPublicKey: new Uint8Array(16) }),
    ).rejects.toThrow(RangeError);

    await objectStore.put(vaultJsonKey(VAULT_ID), new TextEncoder().encode('{"formatVersion":1}'));
    await expect(service.createVault({ displayName: 'Alice', deviceName: 'Mac' })).rejects.toThrow(/already exists/i);
    expect([await localStore.get('meta', META_GENESIS_HASH_KEY), loadKeyRing(secureStore), service.state()]).toEqual([
      undefined, null, null,
    ]);

    const fresh = makeFixture(66);
    await fresh.service.createVault({ displayName: 'Alice', deviceName: 'Mac' });
    await expect(fresh.service.createVault({ displayName: 'Alice', deviceName: 'Mac' })).rejects.toThrow(/already pinned/i);
  });
});

describe('members/service (invites, join requests, approval, reject, pending-join, re-link)', () => {
  const ADDR = { endpoint: 'https://s3.example.test', region: 'us-east-1', bucket: 'test-bkt' };
  const CRED = { accessKeyId: 'AKIA-TEST', secretAccessKey: 'SECRET-TEST' };
  const makePeer = (objectStore: InMemoryObjectStore, seed: number, nowRef: { now: number }, onHeartbeat?: () => Promise<void>) => {
    const random = makeRandom(seed), clock: Clock = { now: () => nowRef.now, setTimeout: (fn) => fn, clearTimeout: () => undefined };
    const localStore = new InMemoryLocalStore(), secureStore = makeSecureStore();
    saveBucketCredential(secureStore, CRED);
    const identity = loadOrCreate(secureStore, random);
    const service = createMemberService({ vaultId: VAULT_ID, objectStore, localStore, secureStore, identity, random, clock, bucketAddress: ADDR, onHeartbeat });
    return { random, clock, localStore, secureStore, identity, service };
  };
  async function setupOwnerVault(seed = 101, startMs = 1_700_000_000_000) {
    const nowRef = { now: startMs }, objectStore = new InMemoryObjectStore({ now: () => nowRef.now });
    let heartbeats = 0;
    const owner = makePeer(objectStore, seed, nowRef, async () => { heartbeats += 1; });
    const { genesisHash } = await owner.service.createVault({ displayName: 'Alice Owner', deviceName: 'Alice Laptop' });
    return { nowRef, objectStore, owner, genesisHash, getHeartbeats: () => heartbeats };
  }
  const sealGrant = (signer: ReturnType<typeof makePeer>, target: ReturnType<typeof makePeer>, ring: ReturnType<ReturnType<typeof makePeer>['service']['getKeyRing']>, now: number) =>
    encodeEnvelope(
      { kind: 'grant', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion: '0.2.0', loroVersion: '1.21.1', encryption: 'sealed', vaultId: VAULT_ID, deviceId: signer.identity.deviceId, publicKey: signer.identity.publicKey, createdAt: now },
      seal(target.identity.publicKey, encodeKeyRing(ring!), sealAad(VAULT_ID, target.identity.deviceId, 'grant'), signer.random),
      (b) => signer.identity.sign(b),
    );

  it('encodes/decodes v1 invite & relink QR payloads and rejects malformed codes', () => {
    const token = new Uint8Array(32).fill(0x11), requestKey = new Uint8Array(32).fill(0x22);
    const inv = { v: 1 as const, type: 'invite' as const, vaultId: VAULT_ID, genesisHash: 'a'.repeat(64), s3Endpoint: ADDR.endpoint, s3Region: ADDR.region, s3BucketName: ADDR.bucket, accessKeyId: CRED.accessKeyId, secretAccessKey: CRED.secretAccessKey, inviteId: 'abcdefghijklmnop', token, requestKey, expiresAt: 1_700_099_000_000 };
    const rel = { v: 1 as const, type: 'relink' as const, vaultId: VAULT_ID, genesisHash: 'a'.repeat(64), s3Endpoint: ADDR.endpoint, s3Region: ADDR.region, s3BucketName: ADDR.bucket, accessKeyId: CRED.accessKeyId, secretAccessKey: CRED.secretAccessKey };
    expect([decodeQrPayload(encodeQrPayload(inv)), decodeQrPayload(`  ${encodeQrPayload(rel)}\n`)]).toEqual([inv, rel]);
    expect(() => decodeQrPayload('not-valid-base64!!!')).toThrow(/Invalid QR/);
    expect(() => decodeQrPayload(Buffer.from(msgpackEncode({ ...rel, v: 2 })).toString('base64url'))).toThrow(/version/i);
    expect(() => decodeQrPayload(Buffer.from(msgpackEncode({ ...rel, type: 'other' })).toString('base64url'))).toThrow(/type/i);
    expect(() => decodeQrPayload(Buffer.from(msgpackEncode({ ...inv, token: new Uint8Array(16) })).toString('base64url'))).toThrow(/token/i);
    expect(() => decodeQrPayload(Buffer.from(msgpackEncode({ ...inv, inviteId: '../bad' })).toString('base64url'))).toThrow(/inviteId/i);
  });

  it('completes async invite, approval with heartbeat, grant verification, same-person linking, and keeps bucket ciphertext-only', async () => {
    const { nowRef, objectStore, owner, genesisHash, getHeartbeats } = await setupOwnerVault(110);
    const bob = makePeer(objectStore, 210, nowRef), inv = await owner.service.createInvite({ displayName: 'Bob Editor', role: 'editor' });
    expect([inv.inviteId.length, inv.expiresAt]).toEqual([26, nowRef.now + INVITE_TTL_MS]);
    const invEnv = decodeEnvelope((await objectStore.get(inviteKey(VAULT_ID, inv.inviteId)))!);
    expect([verifyEnvelope(invEnv, { expectedKind: 'invite', expectedVaultId: VAULT_ID }), invEnv.header.encryption]).toEqual(['ok', 'data-key']);

    expect(await bob.service.submitJoinRequest(inv.qrPayload, 'Bob Pixel')).toEqual({ inviteId: inv.inviteId, fingerprint: bob.identity.fingerprint(), expiresAt: inv.expiresAt });
    expect(await bob.service.pendingJoinStatus()).toMatchObject({ inviteId: inv.inviteId, deviceName: 'Bob Pixel', genesisHash });
    expect([await bob.service.checkGrantOnce(), bob.service.getKeyRing()]).toEqual(['pending', null]);

    const pending = await owner.service.refreshJoinRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ inviteId: inv.inviteId, displayName: 'Bob Editor', role: 'editor', deviceId: bob.identity.deviceId, deviceName: 'Bob Pixel', fingerprint: bob.identity.fingerprint() });
    expect(owner.service.joinRequests$.get()).toEqual(pending);

    await owner.service.approve(inv.inviteId);
    expect([getHeartbeats(), owner.service.joinRequests$.get().length, Boolean(await objectStore.get(grantKey(VAULT_ID, inv.inviteId, owner.identity.deviceId)))]).toEqual([1, 0, true]);
    expect([await bob.service.checkGrantOnce(), await bob.service.pendingJoinStatus(), bob.service.getKeyRing()?.vaultId, bob.service.state()?.activeDevices.has(bob.identity.deviceId), bob.service.state()?.owners.has(bob.identity.deviceId)]).toEqual(['approved', null, VAULT_ID, true, false]);

    // Same-person device linking reuses personId
    const alicePersonId = owner.service.state()!.knownDevices.get(owner.identity.deviceId)!.personId;
    const phone = makePeer(objectStore, 211, nowRef), linkInv = await owner.service.createInvite({ displayName: 'Alice Owner', role: 'owner', personId: alicePersonId });
    await phone.service.submitJoinRequest(linkInv.qrPayload, 'Alice iPhone');
    await owner.service.approve(linkInv.inviteId);
    expect([await phone.service.checkGrantOnce(), phone.service.state()?.knownDevices.get(phone.identity.deviceId)?.personId, phone.service.state()?.owners.has(phone.identity.deviceId)]).toEqual(['approved', alicePersonId, true]);
    expect(() => objectStore.plaintextScan(['Alice Owner', 'Alice Laptop', 'Bob Editor', 'Bob Pixel', 'Alice iPhone'])).not.toThrow();
  });

  it('verifies invite Ed25519 proof and maps duplicate requests and HTTP 412 to already-used', async () => {
    const { nowRef, objectStore, owner } = await setupOwnerVault(120);
    const inv = await owner.service.createInvite({ displayName: 'Carol', role: 'editor' });
    const parsed = decodeQrPayload(inv.qrPayload);
    if (parsed.type !== 'invite') throw new Error('expected invite');

    await makePeer(objectStore, 220, nowRef).service.submitJoinRequest(encodeQrPayload({ ...parsed, token: new Uint8Array(32).fill(0x99) }), 'Bad Box');
    expect(await owner.service.refreshJoinRequests()).toEqual([]);
    await expect(owner.service.approve(inv.inviteId)).rejects.toThrow(/invalid or expired/i);

    const second = makePeer(objectStore, 221, nowRef);
    await expect(second.service.submitJoinRequest(inv.qrPayload, 'Second Box')).rejects.toThrow('This invite was already used');
    expect(await second.service.pendingJoinStatus()).toBeNull();

    const inv2 = await owner.service.createInvite({ displayName: 'Dan', role: 'editor' });
    objectStore.failNext('put', 1, 412);
    await expect(makePeer(objectStore, 222, nowRef).service.submitJoinRequest(inv2.qrPayload, 'Third Box')).rejects.toThrow('This invite was already used');
  });

  it('enforces invite expiry on submitJoinRequest, refreshJoinRequests, and checkGrantOnce', async () => {
    const { nowRef, objectStore, owner } = await setupOwnerVault(130);
    const inv = await owner.service.createInvite({ displayName: 'Eve', role: 'editor' }), eve = makePeer(objectStore, 230, nowRef);
    await eve.service.submitJoinRequest(inv.qrPayload, 'Eve Tablet');
    nowRef.now = inv.expiresAt;
    expect([await eve.service.checkGrantOnce(), await owner.service.refreshJoinRequests(), Boolean(await eve.service.pendingJoinStatus())]).toEqual(['expired', [], true]);
    await expect(makePeer(objectStore, 231, nowRef).service.submitJoinRequest(inv.qrPayload, 'Late')).rejects.toThrow(/expired/i);
  });

  it('rejects grants from non-owners or missing add entries, rejects forged invites, then accepts valid owner grant', async () => {
    const { nowRef, objectStore, owner } = await setupOwnerVault(140);
    const bob = makePeer(objectStore, 240, nowRef), bobInv = await owner.service.createInvite({ displayName: 'Bob', role: 'editor' });
    await bob.service.submitJoinRequest(bobInv.qrPayload, 'Bob Phone');
    await owner.service.approve(bobInv.inviteId);
    expect(await bob.service.checkGrantOnce()).toBe('approved');

    const carol = makePeer(objectStore, 241, nowRef), carolInv = await owner.service.createInvite({ displayName: 'Carol', role: 'editor' });
    await carol.service.submitJoinRequest(carolInv.qrPayload, 'Carol Laptop');
    const realRing = bob.service.getKeyRing()!;
    await objectStore.put(grantKey(VAULT_ID, carolInv.inviteId, bob.identity.deviceId), sealGrant(bob, carol, realRing, nowRef.now));
    expect([await carol.service.checkGrantOnce(), carol.service.getKeyRing(), carol.service.state()]).toEqual(['pending', null, null]);
    expect((await owner.service.refreshJoinRequests()).map((r) => r.inviteId)).toEqual([carolInv.inviteId]);

    // Owner grant without member-log add is also rejected; real approve succeeds alongside Bob's rogue grant
    await objectStore.put(grantKey(VAULT_ID, carolInv.inviteId, owner.identity.deviceId), sealGrant(owner, carol, realRing, nowRef.now));
    expect([await carol.service.checkGrantOnce(), carol.service.getKeyRing()]).toEqual(['pending', null]);
    await owner.service.approve(carolInv.inviteId);
    expect([await carol.service.checkGrantOnce(), carol.service.state()?.activeDevices.has(carol.identity.deviceId)]).toEqual(['approved', true]);

    // Non-owner forged invite is ignored by owner
    const fakeInvId = 'zzzzzzzzzzzzzzzzzzzzzzzzzz', k1 = dataKey(VAULT_ID, 1, realRing.secrets[0].secret);
    const fakePlain = msgpackEncode({ personId: 'p1', displayName: 'Mallory', role: 'owner', expiresAt: nowRef.now + INVITE_TTL_MS, tokenPublicKey: ed25519.getPublicKey(new Uint8Array(32).fill(5)), requestKey: new Uint8Array(32).fill(6) });
    await objectStore.put(inviteKey(VAULT_ID, fakeInvId), encodeEnvelope({ kind: 'invite', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion: '0.2.0', loroVersion: '1.21.1', encryption: 'data-key', epoch: 1, vaultId: VAULT_ID, deviceId: bob.identity.deviceId, publicKey: bob.identity.publicKey, createdAt: nowRef.now }, (raw) => sealPayload(k1, fakePlain, raw, bob.random), (b) => bob.identity.sign(b)));
    await objectStore.put(joinRequestKey(VAULT_ID, fakeInvId), (await objectStore.get(joinRequestKey(VAULT_ID, carolInv.inviteId)))!);
    expect(await owner.service.refreshJoinRequests()).toEqual([]);
  });

  it('rejects invites locally with 24h pruning, cancels pending joins cleanly, and generates relinkCode for owners & editors only', async () => {
    const { nowRef, objectStore, owner, genesisHash } = await setupOwnerVault(150);
    const inv = await owner.service.createInvite({ displayName: 'Frank', role: 'editor' }), frank = makePeer(objectStore, 250, nowRef);
    await frank.service.submitJoinRequest(inv.qrPayload, 'Frank PC');
    expect((await owner.service.refreshJoinRequests()).map((r) => r.inviteId)).toEqual([inv.inviteId]);

    await owner.service.reject(inv.inviteId);
    expect([owner.service.joinRequests$.get(), await owner.service.refreshJoinRequests(), await owner.localStore.get('meta', META_DISMISSED_INVITES_KEY)]).toEqual([[], [], [{ inviteId: inv.inviteId, dismissedAt: nowRef.now }]]);
    nowRef.now += INVITE_TTL_MS + 1;
    await owner.service.refreshJoinRequests();
    expect(await owner.localStore.get('meta', META_DISMISSED_INVITES_KEY)).toEqual([]);

    expect([await frank.localStore.get('meta', META_PENDING_JOIN_KEY), await frank.localStore.get('meta', META_GENESIS_HASH_KEY), frank.secureStore.get(SECURE_KEY_BUCKET_CREDENTIAL)]).not.toContain(undefined);
    await frank.service.cancelPendingJoin();
    expect([await frank.service.pendingJoinStatus(), await frank.localStore.get('meta', META_GENESIS_HASH_KEY), frank.secureStore.get(SECURE_KEY_BUCKET_CREDENTIAL)]).toEqual([null, undefined, null]);

    expect(() => frank.service.relinkCode()).toThrow(/active member/i);
    const ownerRelink = decodeQrPayload(owner.service.relinkCode());
    expect(ownerRelink).toEqual({ v: 1, type: 'relink', vaultId: VAULT_ID, genesisHash, s3Endpoint: ADDR.endpoint, s3Region: ADDR.region, s3BucketName: ADDR.bucket, accessKeyId: CRED.accessKeyId, secretAccessKey: CRED.secretAccessKey });

    const ed = makePeer(objectStore, 251, nowRef), edInv = await owner.service.createInvite({ displayName: 'Grace', role: 'editor' });
    await ed.service.submitJoinRequest(edInv.qrPayload, 'Grace Mac');
    await owner.service.approve(edInv.inviteId);
    expect([await ed.service.checkGrantOnce(), decodeQrPayload(ed.service.relinkCode())]).toEqual(['approved', ownerRelink]);
    await expect(ed.service.createInvite({ displayName: 'Nope', role: 'editor' })).rejects.toThrow(/owner/i);
    await expect(ed.service.approve(edInv.inviteId)).rejects.toThrow(/owner/i);
  });
});
