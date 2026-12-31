import { ed25519 } from '@noble/curves/ed25519';
import { LoroDoc } from 'loro-crdt';
import { KeyRing, MAX_BRIDGE_K, bridgePeer, dataKey, sealPayload } from '../../src/core/members/crypto';
import { DecodedMemberLogEntry, MemberOp, MemberRole, MemberState, foldMemberState } from '../../src/core/members/log';
import { genesisPeerFor, genesisUpdate } from '../../src/core/model/genesis';
import { Clock, Logger, Random } from '../../src/core/ports';
import { deriveMainPeer } from '../../src/core/sync/device-identity';
import { BackupStatusObservable } from '../../src/core/sync/diagnostics';
import { BatchPart, DecodedEnvelope, EnvelopeHeader, FORMAT_VERSION, MIN_READER_VERSION, VAULT_DOC_ID, decodeEnvelope, deriveDeviceId, encodeEnvelope } from '../../src/core/sync/envelope';
import { BatchVerifier, MAX_BRIDGE_KS, READ_ONLY_UPDATE_NOTICE, verifyBatch } from '../../src/core/sync/verifier';

const VAULT = 'vault-r2';
const SEC1 = new Uint8Array(32).fill(0x11), SEC2 = new Uint8Array(32).fill(0x22);
const RING1: KeyRing = { vaultId: VAULT, secrets: [{ epoch: 1, secret: SEC1 }] };
const RING12: KeyRing = { vaultId: VAULT, secrets: [{ epoch: 1, secret: SEC1 }, { epoch: 2, secret: SEC2 }] };

const mkRand = (s = 1): Random => { let n = s; return { bytes: (k) => Uint8Array.from({ length: k }, () => (n++ * 37) & 0xff) }; };
const mkClock = (): Clock => ({ now: () => 1_000_000, setTimeout: () => 0, clearTimeout: () => undefined });
const mkLogger = (): Logger => ({ debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined });

function mkActor(fill: number, personId: string, displayName: string, role: MemberRole, deviceName: string) {
  const priv = new Uint8Array(32).fill(fill), publicKey = ed25519.getPublicKey(priv), deviceId = deriveDeviceId(publicKey);
  return {
    priv, publicKey, deviceId, mainPeer: deriveMainPeer(publicKey), sign: (b: Uint8Array) => ed25519.sign(b, priv),
    person: { personId, displayName, role }, device: { deviceId, publicKey, deviceName },
  };
}
type Actor = ReturnType<typeof mkActor>;

const mkLogEntry = (hash: string, seq: number, parents: string[], op: MemberOp, signer: Actor, envelopeEpoch = 1): DecodedMemberLogEntry =>
  ({ hash, entry: { seq, parents, nonce: new Uint8Array(16).fill(seq + 1), op }, signerDeviceId: signer.deviceId, signerPublicKey: signer.publicKey, envelopeEpoch });
const foldState = (entries: DecodedMemberLogEntry[]): MemberState => foldMemberState(entries, entries[0].hash).state;

function makeTextUpdate(peer: bigint, text: string, opts: { recordTimestamp?: boolean; container?: 'text' | 'map-text' | 'extra' } = {}): Uint8Array {
  const doc = new LoroDoc();
  doc.setPeerId(peer);
  doc.setRecordTimestamp(opts.recordTimestamp ?? false);
  if (opts.container === 'map-text') doc.getMap('text').set('k', text);
  else {
    doc.getText('text').insert(0, text);
    if (opts.container === 'extra') doc.getMap('extra').set('x', 1);
  }
  doc.commit();
  return doc.export({ mode: 'update' });
}

function packEncryptedBatch(opts: {
  actor: Actor; parts?: Array<{ docId: string; bytes: Uint8Array }>; rawParts?: BatchPart[]; rawPlaintext?: Uint8Array;
  seq?: number; epoch?: number; secret?: Uint8Array; bridgeKs?: number[]; vaultId?: string;
  minReaderVersion?: number; kind?: EnvelopeHeader['kind']; aadOverride?: Uint8Array;
}): { decoded: DecodedEnvelope; plaintext: Uint8Array } {
  const entries = opts.parts ?? [];
  let plaintext = opts.rawPlaintext ?? new Uint8Array(0);
  let parts: BatchPart[];
  if (opts.rawParts) {
    parts = opts.rawParts;
  } else {
    let total = 0;
    parts = entries.map((e) => { const p = { docId: e.docId, offset: total, length: e.bytes.length }; total += e.bytes.length; return p; });
    plaintext = new Uint8Array(total);
    let off = 0;
    for (const e of entries) { plaintext.set(e.bytes, off); off += e.bytes.length; }
  }
  const epoch = opts.epoch ?? 1, vaultId = opts.vaultId ?? VAULT;
  const key = dataKey(vaultId, epoch, opts.secret ?? (epoch === 2 ? SEC2 : SEC1));
  const header: EnvelopeHeader = {
    kind: opts.kind ?? 'batch', formatVersion: opts.minReaderVersion ?? FORMAT_VERSION,
    minReaderVersion: opts.minReaderVersion ?? MIN_READER_VERSION, pluginVersion: '0.2.0', loroVersion: '1.21.1',
    encryption: 'data-key', epoch, vaultId, deviceId: opts.actor.deviceId, publicKey: opts.actor.publicKey,
    seq: opts.seq ?? 1, createdAt: 1000, parts, ...(opts.bridgeKs !== undefined ? { bridgeKs: opts.bridgeKs } : {}),
  };
  const wire = encodeEnvelope(
    header,
    (rawHeader) => sealPayload(key, plaintext, opts.aadOverride ?? rawHeader, mkRand(epoch + (opts.seq ?? 1))),
    opts.actor.sign,
  );
  return { decoded: decodeEnvelope(wire), plaintext };
}

describe('BatchVerifier.verify (R2 member, cutoff, AEAD, and peer proofs)', () => {
  const owner = mkActor(1, 'p-owner', 'Alice', 'owner', 'Mac');
  const editor = mkActor(2, 'p-editor', 'Bob', 'editor', 'Phone');
  const outsider = mkActor(3, 'p-out', 'Eve', 'editor', 'Rogue');

  const gEntry = mkLogEntry('gen', 0, [], { type: 'genesis', vaultId: VAULT, person: owner.person, device: owner.device }, owner);
  const addEditor = mkLogEntry('add-ed', 1, ['gen'], { type: 'add', person: editor.person, device: editor.device }, owner);
  const rmEditor = mkLogEntry('rm-ed', 2, ['add-ed'], { type: 'remove', target: { deviceId: editor.deviceId }, cutoffs: { [editor.deviceId]: 5 } }, owner, 1);

  const stateOwnerOnly = foldState([gEntry]);
  const stateWithEditor = foldState([gEntry, addEditor]);
  const stateEditorRemoved = foldState([gEntry, addEditor, rmEditor]);

  const mkVerifier = (status?: BackupStatusObservable) => new BatchVerifier({ logger: mkLogger(), clock: mkClock(), status });
  const exp = (actor: Actor, seq = 1) => ({ expectedVaultId: VAULT, expectedDeviceId: actor.deviceId, expectedSeq: seq });

  it('handles unsupported minReaderVersion and envelope / seq mismatches as bad-signature', () => {
    const status = new BackupStatusObservable(), verifier = mkVerifier(status);
    const noteBytes = makeTextUpdate(owner.mainPeer, 'hello');

    const future = packEncryptedBatch({ actor: owner, parts: [{ docId: 'n1', bytes: noteBytes }], minReaderVersion: FORMAT_VERSION + 1 });
    expect(verifier.verify(future.decoded, exp(owner), stateOwnerOnly, {}, RING1)).toBe('unsupported');
    expect([verifier.isReadOnly(), status.get().readOnlyReason]).toEqual([true, READ_ONLY_UPDATE_NOTICE]);

    const ok = packEncryptedBatch({ actor: owner, parts: [{ docId: 'n1', bytes: noteBytes }], seq: 3 });
    expect(verifyBatch(ok.decoded, { expectedVaultId: VAULT, expectedDeviceId: owner.deviceId, expectedSeq: 4 })).toEqual({ invalid: expect.stringMatching(/seq/i) });
    expect(verifier.verify(ok.decoded, exp(owner, 4), stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'bad-signature' });
    expect(verifier.verify(ok.decoded, { expectedVaultId: 'other', expectedDeviceId: owner.deviceId, expectedSeq: 3 }, stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'bad-signature' });
    expect(verifier.verify(ok.decoded, { expectedVaultId: VAULT, expectedDeviceId: editor.deviceId, expectedSeq: 3 }, stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'bad-signature' });

    const wrongKind = packEncryptedBatch({ actor: owner, parts: [{ docId: 'n1', bytes: noteBytes }], kind: 'snapshot' });
    expect(verifier.verify(wrongKind.decoded, exp(owner), stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'bad-signature' });

    const badSig = { ...ok.decoded, signature: ok.decoded.signature.map((b, i) => (i === 0 ? b ^ 0xff : b)) };
    expect(verifier.verify(badSig, exp(owner, 3), stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'bad-signature' });
  });

  it('quarantines unknown-device and accepts the same batch once a late add lands', () => {
    const verifier = mkVerifier();
    const batch = packEncryptedBatch({ actor: editor, parts: [{ docId: 'n1', bytes: makeTextUpdate(editor.mainPeer, 'late') }] });
    expect(verifier.verify(batch.decoded, exp(editor), stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'unknown-device' });
    expect(verifier.verify(batch.decoded, exp(editor), stateWithEditor, {}, RING1)).toEqual({ status: 'ok', plaintext: batch.plaintext });
  });

  it('enforces removal cutoffs and adopted post-cutoff epoch bounds', () => {
    const verifier = mkVerifier(), bytes = makeTextUpdate(editor.mainPeer, 'edit');
    const atCutoff = packEncryptedBatch({ actor: editor, parts: [{ docId: 'n1', bytes }], seq: 5, epoch: 1 });
    const postEp1 = packEncryptedBatch({ actor: editor, parts: [{ docId: 'n1', bytes }], seq: 7, epoch: 1 });
    const postEp2 = packEncryptedBatch({ actor: editor, parts: [{ docId: 'n1', bytes }], seq: 7, epoch: 2 });
    const beyondAdopted = packEncryptedBatch({ actor: editor, parts: [{ docId: 'n1', bytes }], seq: 8, epoch: 1 });

    expect(verifier.verify(atCutoff.decoded, exp(editor, 5), stateEditorRemoved, {}, RING12)).toEqual({ status: 'ok', plaintext: atCutoff.plaintext });
    expect(verifier.verify(postEp1.decoded, exp(editor, 7), stateEditorRemoved, {}, RING12)).toEqual({ status: 'quarantine', reason: 'removed' });
    expect(verifier.verify(postEp1.decoded, exp(editor, 7), stateEditorRemoved, { [editor.deviceId]: 7 }, RING12)).toEqual({ status: 'ok', plaintext: postEp1.plaintext });
    expect(verifier.verify(postEp2.decoded, exp(editor, 7), stateEditorRemoved, { [editor.deviceId]: 7 }, RING12)).toEqual({ status: 'quarantine', reason: 'removed' });
    expect(verifier.verify(beyondAdopted.decoded, exp(editor, 8), stateEditorRemoved, { [editor.deviceId]: 7 }, RING12)).toEqual({ status: 'quarantine', reason: 'removed' });
  });

  it('quarantines no-key, bad AEAD auth, invalid part bounds, and preserves §4 check order', () => {
    const verifier = mkVerifier(), bytes = makeTextUpdate(owner.mainPeer, 'x');
    const ep2 = packEncryptedBatch({ actor: owner, parts: [{ docId: 'n1', bytes }], epoch: 2 });
    expect(verifier.verify(ep2.decoded, exp(owner), stateOwnerOnly, {}, null)).toEqual({ status: 'quarantine', reason: 'no-key' });
    expect(verifier.verify(ep2.decoded, exp(owner), stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'no-key' });

    const wrongSecret = packEncryptedBatch({ actor: owner, parts: [{ docId: 'n1', bytes }], secret: new Uint8Array(32).fill(0x99) });
    expect(verifier.verify(wrongSecret.decoded, exp(owner), stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'bad-signature' });
    const wrongAad = packEncryptedBatch({ actor: owner, parts: [{ docId: 'n1', bytes }], aadOverride: new Uint8Array([1, 2, 3]) });
    expect(verifier.verify(wrongAad.decoded, exp(owner), stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'bad-signature' });

    for (const rawParts of [
      [{ docId: 'n1', offset: 0, length: bytes.length + 1 }],
      [{ docId: 'n1', offset: -1, length: 1 }],
      [{ docId: 'n1', offset: 0, length: -1 }],
    ]) {
      const badBounds = packEncryptedBatch({ actor: owner, rawParts, rawPlaintext: bytes, bridgeKs: [9999] });
      expect(verifier.verify(badBounds.decoded, exp(owner), stateOwnerOnly, {}, RING1)).toEqual({ status: 'quarantine', reason: 'bad-signature' });
      expect(verifier.verify(badBounds.decoded, exp(owner), stateOwnerOnly, {}, null)).toEqual({ status: 'quarantine', reason: 'no-key' });
    }

    const outBatch = packEncryptedBatch({ actor: outsider, parts: [{ docId: 'n1', bytes: makeTextUpdate(outsider.mainPeer, 'a') }] });
    expect(verifier.verify(outBatch.decoded, exp(outsider), stateOwnerOnly, {}, null)).toEqual({ status: 'quarantine', reason: 'unknown-device' });
    const rmBatch = packEncryptedBatch({ actor: editor, parts: [{ docId: 'n1', bytes: makeTextUpdate(editor.mainPeer, 'a') }], seq: 9 });
    expect(verifier.verify(rmBatch.decoded, exp(editor, 9), stateEditorRemoved, {}, null)).toEqual({ status: 'quarantine', reason: 'removed' });
  });

  it('accepts main peers, declared bridge peers (1..4096, <= 64), note genesis, and empty heartbeats', () => {
    const verifier = mkVerifier();
    const ks64 = Array.from({ length: MAX_BRIDGE_KS }, (_, i) => (i === 63 ? MAX_BRIDGE_K : i + 1));
    const multi = packEncryptedBatch({
      actor: owner,
      bridgeKs: ks64,
      parts: [
        { docId: VAULT_DOC_ID, bytes: makeTextUpdate(owner.mainPeer, 'tree') },
        { docId: 'note-1', bytes: genesisUpdate('note-1', 'Initial note text').bytes },
        { docId: 'note-2', bytes: makeTextUpdate(bridgePeer(owner.publicKey, 1), 'fork1') },
        { docId: 'note-3', bytes: makeTextUpdate(bridgePeer(owner.publicKey, MAX_BRIDGE_K), 'forkMax') },
        { docId: 'note-empty', bytes: genesisUpdate('note-empty', '').bytes },
      ],
    });
    expect(verifier.verify(multi.decoded, exp(owner), stateOwnerOnly, {}, RING1)).toEqual({ status: 'ok', plaintext: multi.plaintext });

    const heartbeat = packEncryptedBatch({ actor: owner, parts: [] });
    expect(verifier.verify(heartbeat.decoded, exp(owner), stateOwnerOnly, {}, RING1)).toEqual({ status: 'ok', plaintext: heartbeat.plaintext });
  });

  it('rejects foreign peers: vault genesis, mixed/invalid genesis, >64 or invalid bridgeKs, undeclared k, borrowed main peer', () => {
    const verifier = mkVerifier();
    const expectForeign = (opts: Parameters<typeof packEncryptedBatch>[0]) => {
      const { decoded } = packEncryptedBatch(opts);
      expect(verifier.verify(decoded, exp(opts.actor, opts.seq ?? 1), stateWithEditor, {}, RING1))
        .toEqual({ status: 'quarantine', reason: 'foreign-peer' });
    };

    expectForeign({ actor: owner, parts: [{ docId: VAULT_DOC_ID, bytes: genesisUpdate(VAULT_DOC_ID, 'vault').bytes }] });

    const mixedDoc = new LoroDoc();
    mixedDoc.import(genesisUpdate('note-mix', 'hello').bytes);
    mixedDoc.setPeerId(owner.mainPeer);
    mixedDoc.getText('text').insert(5, '!');
    mixedDoc.commit();
    expectForeign({ actor: owner, parts: [{ docId: 'note-mix', bytes: mixedDoc.export({ mode: 'update' }) }] });

    const twoChanges = new LoroDoc();
    twoChanges.setPeerId(genesisPeerFor('n-two', 'ab'));
    twoChanges.setRecordTimestamp(false);
    twoChanges.getText('text').insert(0, 'a');
    twoChanges.commit({ message: 'c1' });
    twoChanges.getText('text').insert(1, 'b');
    twoChanges.commit({ message: 'c2' });
    expectForeign({ actor: owner, parts: [{ docId: 'n-two', bytes: twoChanges.export({ mode: 'update' }) }] });

    expectForeign({ actor: owner, parts: [{ docId: 'n-ts', bytes: makeTextUpdate(genesisPeerFor('n-ts', 'hi'), 'hi', { recordTimestamp: true }) }] });
    expectForeign({ actor: owner, parts: [{ docId: 'n-extra', bytes: makeTextUpdate(genesisPeerFor('n-extra', 'hi'), 'hi', { container: 'extra' }) }] });
    expectForeign({ actor: owner, parts: [{ docId: 'n-map', bytes: makeTextUpdate(genesisPeerFor('n-map', ''), 'hi', { container: 'map-text' }) }] });
    expectForeign({ actor: owner, parts: [{ docId: 'n-wrong', bytes: genesisUpdate('n-other', 'hi').bytes }] });

    const baseDoc = new LoroDoc();
    baseDoc.setPeerId(owner.mainPeer);
    baseDoc.getText('text').insert(0, 'x');
    baseDoc.commit();
    const vv = baseDoc.version();
    baseDoc.setPeerId(genesisPeerFor('n-dep', 'xy'));
    baseDoc.setRecordTimestamp(false);
    baseDoc.getText('text').insert(1, 'y');
    baseDoc.commit();
    expectForeign({ actor: owner, parts: [{ docId: 'n-dep', bytes: baseDoc.export({ mode: 'update', from: vv }) }] });

    const mainPart = [{ docId: 'n1', bytes: makeTextUpdate(owner.mainPeer, 'ok') }];
    expectForeign({ actor: owner, parts: mainPart, bridgeKs: Array.from({ length: MAX_BRIDGE_KS + 1 }, (_, i) => i + 1) });
    expectForeign({ actor: owner, parts: mainPart, bridgeKs: [MAX_BRIDGE_K + 1] });
    expectForeign({ actor: owner, parts: mainPart, bridgeKs: [0] });
    expectForeign({ actor: owner, parts: [{ docId: 'n1', bytes: makeTextUpdate(bridgePeer(owner.publicKey, 7), 'fork') }], bridgeKs: [1, 2] });
    expectForeign({ actor: editor, parts: [{ docId: 'n1', bytes: makeTextUpdate(owner.mainPeer, 'stolen') }] });
    expectForeign({ actor: owner, parts: [{ docId: 'n1', bytes: new Uint8Array([1, 2, 3, 4]) }] });
  });
});
