import { ed25519 } from '@noble/curves/ed25519';
import { Clock, Random, SecureStore } from '../../src/core/ports';
import { DeviceIdentity, loadOrCreate } from '../../src/core/sync/device-identity';
import {
  FORMAT_VERSION, decodeEnvelope, memberLogKey, secretKeyRingKey, vaultJsonKey, verifyEnvelope,
} from '../../src/core/sync/envelope';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';
import {
  RECOVERY_RECIPIENT_ID, createEpoch, createRecoveryKey, fetchLatestKeyRing, loadKeyRing,
} from '../../src/core/members/crypto';
import {
  META_GENESIS_HASH_KEY, MemberLogStore, MemberState, encodeEntry,
} from '../../src/core/members/log';
import {
  PendingJoinRequest, VaultMetadataJson, createMemberService,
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
