import { ed25519 } from '@noble/curves/ed25519';
import { createAuthorResolver } from '../../src/core/history/author-resolver';
import { HistoryService } from '../../src/core/history/history.service';
import { getColor, getInitials } from '../../src/core/history/history-utils';
import { bridgePeer } from '../../src/core/members/crypto';
import type { KnownDevice, MemberState, Person, RemovalRecord } from '../../src/core/members/log';
import { genesisUpdate } from '../../src/core/model/genesis';
import { NoteStore } from '../../src/core/model/note-store';
import { VaultModel } from '../../src/core/model/vault-model';
import type { Clock, Logger } from '../../src/core/ports';
import { deriveMainPeer } from '../../src/core/sync/device-identity';
import { deriveDeviceId } from '../../src/core/sync/envelope';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';

const makeClock = (): Clock => ({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
});
const noopLogger: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

function makeDevice(seed: number, personId: string, deviceName: string): KnownDevice {
  const publicKey = ed25519.getPublicKey(new Uint8Array(32).fill(seed));
  return { deviceId: deriveDeviceId(publicKey), publicKey, deviceName, personId };
}

function buildState(persons: Person[], devices: KnownDevice[], removed: Record<string, RemovalRecord> = {}): MemberState {
  const personMap = new Map(persons.map((p) => [p.personId, p]));
  const activeDevices = new Set<string>();
  const owners = new Set<string>();
  for (const d of devices) {
    if (!Object.prototype.hasOwnProperty.call(removed, d.deviceId)) {
      activeDevices.add(d.deviceId);
      if (personMap.get(d.personId)?.role === 'owner') owners.add(d.deviceId);
    }
  }
  return {
    genesisHash: '0'.repeat(64),
    persons: personMap,
    knownDevices: new Map(devices.map((d) => [d.deviceId, d])),
    activeDevices,
    owners,
    removed,
    epoch: { n: 1, recipients: Array.from(activeDevices), entryHash: '0'.repeat(64) },
  };
}

describe('History member authors (R2 §12)', () => {
  const alice: Person = { personId: 'person-alice', displayName: 'Alice Ng', role: 'owner' };
  const bob: Person = { personId: 'person-bob', displayName: 'Bob', role: 'editor' };
  const aliceLaptop = makeDevice(11, alice.personId, 'Laptop');
  const alicePhone = makeDevice(12, alice.personId, 'Phone');
  const bobPhone = makeDevice(21, bob.personId, 'iPhone');
  const aliceMain = deriveMainPeer(aliceLaptop.publicKey);
  const bobMain = deriveMainPeer(bobPhone.publicKey);

  let noteStore: NoteStore;
  let vault: VaultModel;

  beforeEach(() => {
    noteStore = new NoteStore({ localStore: new InMemoryLocalStore(), mainPeer: aliceMain, clock: makeClock(), saveDebounceMs: 0 });
    vault = new VaultModel(aliceMain);
  });

  afterEach(async () => {
    await noteStore.close();
  });

  it('resolves main and bridge peers across all geometric waves without stored state and refreshes on state change', () => {
    let state: MemberState | null = null;
    const resolve = createAuthorResolver(() => state);
    expect(resolve(aliceMain)).toEqual({ kind: 'unknown' });

    state = buildState([alice, bob], [aliceLaptop, alicePhone, bobPhone]);
    expect(resolve(aliceMain)).toEqual({
      kind: 'member', personId: alice.personId, displayName: 'Alice Ng', deviceName: 'Laptop', removed: false,
    });
    for (const k of [1, 16, 17, 128, 129, 4096]) {
      expect(resolve(bridgePeer(bobPhone.publicKey, k))).toEqual({
        kind: 'member', personId: bob.personId, displayName: 'Bob', deviceName: 'iPhone', removed: false,
      });
    }
    expect(resolve(999999999999n)).toEqual({ kind: 'unknown' });

    // Single-device removal marks only alicePhone as removed
    state = buildState([alice, bob], [aliceLaptop, alicePhone, bobPhone], { [alicePhone.deviceId]: { cutoff: 4, removalEpoch: 1 } });
    expect(resolve(deriveMainPeer(alicePhone.publicKey))).toMatchObject({ kind: 'member', deviceName: 'Phone', removed: true });
    expect(resolve(aliceMain)).toMatchObject({ kind: 'member', deviceName: 'Laptop', removed: false });
  });

  it('detects note genesis as "Initial content" without calling resolveAuthor while resolving vault root changes', async () => {
    const state = buildState([alice], [aliceLaptop]);
    const inner = createAuthorResolver(() => state);
    const spy = jest.fn((peer: bigint) => inner(peer));
    const service = new HistoryService({ noteStore, vault, logger: noopLogger, resolveAuthor: spy });

    const docId = 'note-genesis';
    const gen = genesisUpdate(docId, 'Hello R2');
    const doc = await noteStore.applyGenesis(docId, gen.bytes);
    doc.getText('text').update('Hello R2\nSecond line');
    doc.commit();

    const items = await service.getNoteHistory(docId);
    expect(items.find((i) => i.timestamp === 0)).toMatchObject({ author: { kind: 'initial' }, peerName: 'Initial content' });
    expect(items.find((i) => i.timestamp > 0)).toMatchObject({
      author: { kind: 'member', personId: alice.personId, displayName: 'Alice Ng', deviceName: 'Laptop', removed: false },
      peerName: 'Alice Ng (Laptop)',
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).not.toHaveBeenCalledWith(gen.peer);

    vault.createFile('Notes/a.md', 'md', docId);
    expect(service.getHistory()[0]).toMatchObject({ author: { kind: 'member', personId: alice.personId }, peerName: 'Alice Ng (Laptop)' });
  });

  it('collates main and bridge peers of one person into one editor/color and preserves external edit & revert', async () => {
    const state = buildState([alice, bob], [aliceLaptop, bobPhone]);
    const service = new HistoryService({ noteStore, vault, logger: noopLogger, resolveAuthor: createAuthorResolver(() => state) });

    const docId = 'note-collab';
    const doc = await noteStore.get(docId);
    doc.getText('text').update('Line 1');
    doc.commit();
    const firstFrontier = doc.frontiers();

    const fork = doc.forkAt(firstFrontier);
    const fromVv = fork.version();
    fork.setPeerId(bridgePeer(aliceLaptop.publicKey, 3));
    fork.setRecordTimestamp(true);
    fork.getText('text').update('Line 1\nAgent edit');
    fork.setNextCommitMessage('external edit');
    fork.commit();
    await noteStore.importLocalFork(docId, fork.export({ mode: 'update', from: fromVv }), 3);
    await service.revert(docId, firstFrontier);

    const collated = await service.getCollatedNoteHistory(docId);
    expect(collated).toHaveLength(1);
    expect(collated[0].editors).toEqual([
      expect.objectContaining({
        personId: alice.personId,
        name: 'Alice Ng (Laptop)',
        initials: getInitials('Alice Ng'),
        color: getColor(alice.personId),
        removed: false,
      }),
    ]);
    expect(collated[0].nestedEdits.map((e) => e.message)).toEqual(expect.arrayContaining(['external edit', 'Reverted to earlier version']));
  });

  it('keeps removed member names with removed: true and shows unknown peers as "Unknown device"', async () => {
    const state = buildState([alice, bob], [aliceLaptop, bobPhone], { [bobPhone.deviceId]: { cutoff: 10, removalEpoch: 1 } });
    const service = new HistoryService({ noteStore, vault, logger: noopLogger, resolveAuthor: createAuthorResolver(() => state) });

    const docId = 'note-removed-unknown';
    const doc = await noteStore.get(docId);
    doc.getText('text').update('Base');
    doc.commit();
    const base = doc.frontiers();

    for (const [peer, text] of [[bobMain, 'Base\nBob edit'], [777788889999n, 'Base\nUnknown edit']] as const) {
      const f = doc.forkAt(base);
      const vv = f.version();
      f.setPeerId(peer);
      f.setRecordTimestamp(true);
      f.getText('text').update(text);
      f.commit();
      await noteStore.importLocalFork(docId, f.export({ mode: 'update', from: vv }));
    }

    const editors = (await service.getCollatedNoteHistory(docId)).flatMap((s) => s.editors);
    expect(editors.find((e) => e.personId === bob.personId)).toMatchObject({
      name: 'Bob (iPhone)', initials: 'BO', color: getColor(bob.personId), removed: true,
    });
    const unknownEd = editors.find((e) => e.id === '777788889999');
    expect(unknownEd).toMatchObject({ name: 'Unknown device', color: getColor('777788889999') });
    expect(unknownEd?.personId).toBeUndefined();
    expect(unknownEd?.removed).toBeUndefined();
  });
});
