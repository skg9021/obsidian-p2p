import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { Random, SecureStore } from '../../src/core/ports';
import { deriveMainPeer } from '../../src/core/sync/device-identity';
import { base32Encode, decodeEnvelope, deriveDeviceId, memberLogKey, secretKeyRingKey } from '../../src/core/sync/envelope';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';
import { EnvelopeSigner, KeyRing, RECOVERY_RECIPIENT_ID, cacheKeyRing, createEpoch, createRecoveryKey, fetchLatestKeyRing, loadKeyRing } from '../../src/core/members/crypto';
import { DecodedMemberLogEntry, Device, META_GENESIS_HASH_KEY, META_MEMBER_LOG_KEY, MemberLogStore, MemberOp, MemberRole, ParentRef, Person, decodeMemberEntry, encodeEntry, foldMemberState, isActive, isKnown, mainPeerTable, needsNewEpoch, roleOf } from '../../src/core/members/log';

const VAULT = 'vault-test';
const mkRand = (s = 1): Random => { let n = s; return { bytes: (k) => Uint8Array.from({ length: k }, () => (n++ * 53) & 0xff) }; };
const mkSecure = (): SecureStore => { const m = new Map<string, string>(); return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), delete: (k) => void m.delete(k) }; };
function mkActor(fill: number, personId: string, displayName: string, role: MemberRole, deviceName: string) {
  const seed = new Uint8Array(32).fill(fill), publicKey = ed25519.getPublicKey(seed), deviceId = deriveDeviceId(publicKey);
  const signer: EnvelopeSigner = { deviceId, publicKey, sign: (b) => ed25519.sign(b, seed) };
  const person: Person = { personId, displayName, role }, device: Device = { deviceId, publicKey, deviceName };
  return { seed, publicKey, deviceId, signer, x25519Priv: ed25519.utils.toMontgomerySecret(seed), person, device };
}
type Actor = ReturnType<typeof mkActor>;
const genOp = (a: Actor, rec?: Uint8Array): MemberOp => ({ type: 'genesis', vaultId: VAULT, person: a.person, device: a.device, ...(rec ? { recoveryPublicKey: rec } : {}) });
const addOp = (a: Actor): MemberOp => ({ type: 'add', person: a.person, device: a.device });
const mkE = (hash: string, seq: number, parents: string[], op: MemberOp, signer: EnvelopeSigner, envelopeEpoch = 1): DecodedMemberLogEntry =>
  ({ hash, entry: { seq, parents, nonce: new Uint8Array(16).fill(seq + 1), op }, signerDeviceId: signer.deviceId, signerPublicKey: signer.publicKey, envelopeEpoch });

describe('members/log & epoch key rings', () => {
  const o1 = mkActor(1, 'p-o1', 'Alice', 'owner', 'Mac'), o2 = mkActor(2, 'p-o2', 'Bob', 'owner', 'Linux');
  const ed = mkActor(3, 'p-ed', 'Carol', 'editor', 'Phone'), ed2 = mkActor(4, 'p-ed', 'Carol', 'editor', 'iPad');
  const s1 = new Uint8Array(32).fill(0x11), s2 = new Uint8Array(32).fill(0x22), s3 = new Uint8Array(32).fill(0x33);
  const ring1: KeyRing = { vaultId: VAULT, secrets: [{ epoch: 1, secret: s1 }] };

  it('rejects second genesis and handles add, remove, re-add, and helpers', () => {
    const g1 = mkE('g1', 0, [], genOp(o1), o1.signer), g2 = mkE('g2', 0, [], genOp(ed), ed.signer), a1 = mkE('a1', 1, ['g1'], addOp(ed), o1.signer);
    const r1 = mkE('r1', 2, ['a1'], { type: 'remove', target: { deviceId: ed.deviceId }, cutoffs: { [ed.deviceId]: 7 } }, o1.signer, 1);
    const f1 = foldMemberState([g1, g2, a1, r1], 'g1');
    expect([f1.invalid, isKnown(f1.state, ed.deviceId), isActive(f1.state, ed.deviceId), roleOf(f1.state, ed.deviceId), roleOf(f1.state, 'x')])
      .toEqual([[{ hash: 'g2', reason: 'genesis-hash-mismatch' }], true, false, 'editor', null]);
    expect([f1.state.removed[ed.deviceId], mainPeerTable(f1.state).get(deriveMainPeer(ed.publicKey))?.deviceId]).toEqual([{ cutoff: 7, removalEpoch: 1 }, ed.deviceId]);
    const f2 = foldMemberState([g1, a1, r1, mkE('a2', 3, ['r1'], addOp(ed), o1.signer)], 'g1');
    expect([isActive(f2.state, ed.deviceId), f2.state.removed[ed.deviceId]]).toEqual([true, undefined]);
  });

  it('resolves concurrent add vs remove (both hash orders) and concurrent remove max-merge', () => {
    const g = mkE('g', 0, [], genOp(o1), o1.signer), ao2 = mkE('ao2', 1, ['g'], addOp(o2), o1.signer), aed = mkE('aed', 2, ['ao2'], addOp(ed), o1.signer);
    const rmLow = mkE('aaaa', 3, ['aed'], { type: 'remove', target: { personId: ed.person.personId }, cutoffs: { [ed.deviceId]: 4 } }, o1.signer, 1);
    const f1 = foldMemberState([g, ao2, aed, rmLow, mkE('zzzz', 3, ['aed'], addOp(ed2), o2.signer, 1)], 'g').state;
    expect([isKnown(f1, ed2.deviceId), isActive(f1, ed2.deviceId), f1.removed[ed2.deviceId]]).toEqual([true, false, { cutoff: 0, removalEpoch: 1 }]);
    const fRev = foldMemberState([g, ao2, aed, mkE('0000', 3, ['aed'], addOp(ed2), o2.signer), mkE('ffff', 3, ['aed'], { type: 'remove', target: { personId: ed.person.personId }, cutoffs: {} }, o1.signer)], 'g').state;
    const rm2 = mkE('rm2', 3, ['aed'], { type: 'remove', target: { deviceId: ed.deviceId }, cutoffs: { [ed.deviceId]: 2 } }, o2.signer, 2);
    expect([isActive(fRev, ed2.deviceId), foldMemberState([g, ao2, aed, rmLow, rm2], 'g').state.removed[ed.deviceId]]).toEqual([false, { cutoff: 4, removalEpoch: 2 }]);
  });

  it('enforces ancestor-state validity, mutual owner removal, and recovery-signer check', () => {
    const rec = createRecoveryKey(mkRand(9)), badRec = createRecoveryKey(mkRand(99)), o3 = mkActor(5, 'p-o3', 'Recovered', 'owner', 'NewMac');
    const recS: EnvelopeSigner = { deviceId: deriveDeviceId(rec.publicKey), publicKey: rec.publicKey, sign: (b) => ed25519.sign(b, rec.seed) };
    const badS: EnvelopeSigner = { deviceId: deriveDeviceId(badRec.publicKey), publicKey: badRec.publicKey, sign: (b) => ed25519.sign(b, badRec.seed) };
    const g = mkE('g', 0, [], genOp(o1, rec.publicKey), o1.signer), ao2 = mkE('0001', 1, ['g'], addOp(o2), o1.signer);
    const rmO2 = mkE('rmo2', 2, ['0001'], { type: 'remove', target: { deviceId: o2.deviceId }, cutoffs: {} }, o1.signer);
    const rmO1 = mkE('rmo1', 2, ['0001'], { type: 'remove', target: { deviceId: o1.deviceId }, cutoffs: {} }, o2.signer);
    const res = foldMemberState([g, ao2, mkE('ffff', 1, ['g'], addOp(ed), o2.signer), rmO2, rmO1, mkE('bad1', 3, ['rmo1', 'rmo2'], addOp(ed), o1.signer), mkE('bad2', 3, ['rmo1', 'rmo2'], addOp(ed), badS), mkE('okrec', 3, ['rmo1', 'rmo2'], addOp(o3), recS)], 'g');
    expect([res.invalid.map((x) => x.hash), Array.from(res.state.owners), isActive(res.state, o1.deviceId), isActive(res.state, o2.deviceId)]).toEqual([['ffff', 'bad1', 'bad2'], [o3.deviceId], false, false]);
  });

  it('breaks epoch ties by lowest hash and computes needsNewEpoch for concurrent races', () => {
    const g = mkE('g', 0, [], genOp(o1), o1.signer), a1 = mkE('a1', 1, ['g'], addOp(o2), o1.signer), a2 = mkE('a2', 2, ['a1'], addOp(ed), o1.signer);
    const epHi = mkE('ffff', 3, ['a2'], { type: 'secret-epoch', epoch: 2, recipients: [o1.deviceId, o2.deviceId, ed.deviceId] }, o2.signer, 2);
    const epLo = mkE('1111', 3, ['a2'], { type: 'secret-epoch', epoch: 2, recipients: [o1.deviceId, o2.deviceId] }, o1.signer, 2);
    const tie = foldMemberState([g, a1, a2, epHi, epLo], 'g').state;
    const ep3 = mkE('e3', 4, ['1111', 'ffff'], { type: 'secret-epoch', epoch: 3, recipients: [o1.deviceId, o2.deviceId, ed.deviceId] }, o1.signer, 3);
    const rmEd = mkE('rm', 4, ['1111', 'ffff'], { type: 'remove', target: { deviceId: ed.deviceId }, cutoffs: {} }, o2.signer, 2);
    expect([needsNewEpoch(foldMemberState([g], 'g').state), tie.epoch, needsNewEpoch(tie), needsNewEpoch(foldMemberState([g, a1, a2, epHi, epLo, ep3], 'g').state), needsNewEpoch(foldMemberState([g, a1, a2, epHi, epLo, ep3, rmEd], 'g').state)])
      .toEqual([false, { n: 2, recipients: [o1.deviceId, o2.deviceId], entryHash: '1111' }, true, false, true]);
  });

  it('MemberLogStore handles same-seq owners without startAfter, rejects hash/seq mismatch, and preserves rollback copies', async () => {
    const obj = new InMemoryObjectStore(), loc = new InMemoryLocalStore(), sec = mkSecure();
    cacheKeyRing(sec, ring1);
    const store = new MemberLogStore({ vaultId: VAULT, objectStore: obj, localStore: loc, secureStore: sec, random: mkRand(3) });
    const gen = await store.append(genOp(o1), { signer: o1.signer });
    expect(await loc.get('meta', META_GENESIS_HASH_KEY)).toBe(gen.hash);
    const addO2 = await store.append(addOp(o2), { signer: o1.signer });
    const p1: ParentRef[] = [{ hash: addO2.hash, seq: 1 }];
    const eA = encodeEntry(addOp(ed), p1, o1.signer, ring1, 1, VAULT, '0.2.0', '1.21.1', 100, mkRand(10));
    const eB = encodeEntry(addOp(ed2), p1, o2.signer, ring1, 1, VAULT, '0.2.0', '1.21.1', 101, mkRand(20));
    const [lo, hi] = eA.key < eB.key ? [eA, eB] : [eB, eA];
    await obj.put(hi.key, hi.bytes);
    expect((await store.refresh()).added).toBe(1);
    await obj.put(lo.key, lo.bytes);
    expect((await store.refresh()).added).toBe(1);
    expect(store.heads().sort()).toEqual([lo.hash, hi.hash].sort());
    expect(store.missing([lo.hash, 'unseen'])).toEqual(['unseen']);
    await obj.put(memberLogKey(VAULT, 2, 'aaaaaaaaaaaaaaaa'), lo.bytes);
    await obj.put(memberLogKey(VAULT, 99, base32Encode(sha256(lo.bytes)).slice(0, 16)), lo.bytes);
    const refBad = await store.refresh();
    expect([refBad.added, refBad.invalid.map((i) => i.reason).sort()]).toEqual([0, ['key-hash-mismatch', 'key-seq-mismatch']]);
    expect(((await loc.get<unknown[]>('meta', META_MEMBER_LOG_KEY)) ?? []).length).toBe(4);
    obj.simulateHide(lo.key);
    const afterHide = await store.refresh();
    expect([isActive(afterHide.state!, ed.deviceId), isActive(afterHide.state!, ed2.deviceId), decodeMemberEntry(new Uint8Array([0xff]))]).toEqual([true, true, null]);
  });

  it('createEpoch/fetchLatestKeyRing work across GCd middle epoch and cache ring only for owner signer', async () => {
    const obj = new InMemoryObjectStore(), rec = createRecoveryKey(mkRand(41));
    expect(await createEpoch(obj, o1.signer, VAULT, 1, [{ epoch: 1, secret: s1 }], [o1.device, o2.device, ed.device], rec.publicKey, { random: mkRand(1) })).toEqual({ type: 'secret-epoch', epoch: 1, recipients: [o1.deviceId, o2.deviceId, ed.deviceId] });
    await createEpoch(obj, o1.signer, VAULT, 2, [{ epoch: 1, secret: s1 }, { epoch: 2, secret: s2 }], [o1.device, o2.device], rec.publicKey, { random: mkRand(2) });
    const op3 = await createEpoch(obj, o1.signer, VAULT, 3, [{ epoch: 1, secret: s1 }, { epoch: 2, secret: s2 }, { epoch: 3, secret: s3 }], [o1.device, o2.device], rec.publicKey, { random: mkRand(3) });
    await obj.delete([secretKeyRingKey(VAULT, 2, o1.deviceId), secretKeyRingKey(VAULT, 2, o2.deviceId), secretKeyRingKey(VAULT, 2, RECOVERY_RECIPIENT_ID)]);
    const fetched = await fetchLatestKeyRing(obj, VAULT, o2.deviceId, o2.x25519Priv);
    expect([fetched?.signerDeviceId, fetched?.keyRing.secrets.map((x) => x.epoch)]).toEqual([o1.deviceId, [1, 2, 3]]);
    expect((await fetchLatestKeyRing(obj, VAULT, RECOVERY_RECIPIENT_ID, ed25519.utils.toMontgomerySecret(rec.seed)))?.keyRing.secrets.map((x) => x.epoch)).toEqual([1, 2, 3]);
    expect(decodeEnvelope((await obj.get(secretKeyRingKey(VAULT, 3, o2.deviceId)))!).header).toMatchObject({ kind: 'sealed-key', encryption: 'sealed' });

    const loc1 = new InMemoryLocalStore(), sec1 = mkSecure(), s4 = new Uint8Array(32).fill(0x44);
    cacheKeyRing(sec1, { vaultId: VAULT, secrets: [{ epoch: 1, secret: s1 }, { epoch: 2, secret: s2 }, { epoch: 3, secret: s3 }] });
    const ownerLog = new MemberLogStore({ vaultId: VAULT, objectStore: obj, localStore: loc1, secureStore: sec1, random: mkRand(5) });
    const gen = await ownerLog.append(genOp(o1), { signer: o1.signer, epoch: 1 });
    await ownerLog.append(addOp(o2), { signer: o1.signer, epoch: 1 });
    await ownerLog.append(addOp(ed), { signer: o1.signer, epoch: 1 });
    await createEpoch(obj, ed.signer, VAULT, 4, [{ epoch: 1, secret: s1 }, { epoch: 4, secret: s4 }], [o2.device], undefined, { random: mkRand(6) });
    const fake4 = encodeEntry({ type: 'secret-epoch', epoch: 4, recipients: [o2.deviceId] }, ownerLog.headRefs(), ed.signer, { vaultId: VAULT, secrets: [{ epoch: 4, secret: s4 }] }, 4, VAULT, '0.2.0', '1.21.1', 200, mkRand(7));
    await obj.put(fake4.key, fake4.bytes);

    const loc2 = new InMemoryLocalStore(), sec2 = mkSecure();
    cacheKeyRing(sec2, ring1);
    const o2Log = new MemberLogStore({ vaultId: VAULT, objectStore: obj, localStore: loc2, secureStore: sec2, recipientId: o2.deviceId, x25519PrivateKey: () => o2.x25519Priv });
    await o2Log.pinGenesisHash(gen.hash);
    expect([(await o2Log.refresh()).keyRingUpdated, loadKeyRing(sec2)?.secrets.map((x) => x.epoch)]).toEqual([false, [1]]);
    await obj.delete([secretKeyRingKey(VAULT, 4, o2.deviceId), fake4.key]);
    await ownerLog.append(op3, { signer: o1.signer, epoch: 3 });
    const okRes = await o2Log.refresh();
    expect([okRes.keyRingUpdated, okRes.state?.epoch.n, loadKeyRing(sec2)?.secrets.map((x) => x.epoch)]).toEqual([true, 3, [1, 2, 3]]);
  });
});
