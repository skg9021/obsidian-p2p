import { HistoryCollator } from '../../src/core/history/history-collator';
import { HistoryService } from '../../src/core/history/history.service';
import type { HistoryAuthor, HistoryItem } from '../../src/core/history/history-types';
import {
  formatDeviceShortName,
  formatTime,
  getColor,
  getHistoryKey,
  getInitials,
} from '../../src/core/history/history-utils';
import { genesisUpdate } from '../../src/core/model/genesis';
import { NoteLocalUpdate, NoteStore } from '../../src/core/model/note-store';
import { VaultModel } from '../../src/core/model/vault-model';
import type { Clock, Logger } from '../../src/core/ports';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';

function createTestClock(): Clock {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

function createNoopLogger(): Logger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describe('history-utils', () => {
  it('generates initials from multi-word, hyphenated, single-word, and empty names', () => {
    expect(getInitials('John Doe')).toBe('JD');
    expect(getInitials('User peer-1')).toBe('U1');
    expect(getInitials('Device abcd1234')).toBe('DA');
    expect(getInitials('Alpha')).toBe('AL');
    expect(getInitials('')).toBe('??');
  });

  it('generates deterministic hex colors', () => {
    const c1 = getColor('peer-1');
    const c2 = getColor('peer-1');
    expect(c1).toBe(c2);
    expect(c1).toMatch(/^#[0-9A-F]{6}$/);
  });

  it('builds stable history keys and formats timestamps', () => {
    expect(getHistoryKey({ peerId: '123', lamport: 7 })).toBe('123-7');
    expect(typeof formatTime(1_700_000_000_000)).toBe('string');
    expect(formatTime(1_700_000_000_000)).not.toBe('Initial');
    expect(formatTime(0)).toBe('Initial');
    expect(formatTime(-1000)).toBe('Initial');
    expect(formatTime(Number.NaN)).toBe('Initial');
    expect(formatTime(Number.POSITIVE_INFINITY)).toBe('Initial');
  });

  it('formats device short names', () => {
    expect(formatDeviceShortName('abcdefgh12345678')).toBe('Device abcdefgh');
    expect(formatDeviceShortName('short')).toBe('Device short');
    expect(formatDeviceShortName('   ')).toBe('Unknown');
  });
});

describe('HistoryCollator', () => {
  const peer1 = 'peer-1';
  const peer2 = 'peer-2';

  const createItem = (
    peerId: string,
    timestamp: number,
    message = 'Edit',
    lamport = 0,
    author: HistoryAuthor = { kind: 'unknown' },
  ): HistoryItem => ({
    peerId,
    peerName: `User ${peerId}`,
    author,
    timestamp,
    message,
    lamport,
    frontiers: [],
    deps: [],
  });

  it('should return empty array for empty input', () => {
    expect(HistoryCollator.collate([])).toEqual([]);
  });

  it('should group items into sessions within 10 minute active window', () => {
    const now = Date.now();
    const items = [
      createItem(peer1, now, 'Edit 3', 3),
      createItem(peer1, now - 1 * 60 * 1000, 'Edit 2', 2), // 1 min ago (within 2 min idle)
      createItem(peer1, now - 15 * 60 * 1000, 'Edit 1', 1), // 15 mins ago (separate)
    ];

    const collated = HistoryCollator.collate(items);
    expect(collated.length).toBe(2);
    expect(collated[0].nestedEdits.length).toBe(2);
    expect(collated[1].nestedEdits.length).toBe(1);
    expect(collated[0].id).toBe(`session-${peer1}-2`);
    expect(collated[1].id).toBe(`session-${peer1}-1`);
  });

  it('should group different actors into the same session if timing overlaps', () => {
    const now = Date.now();
    const items = [
      createItem(peer1, now, 'Edit 2', 2),
      createItem(peer2, now - 1 * 60 * 1000, 'Edit 1', 1),
    ];

    const collated = HistoryCollator.collate(items);
    expect(collated.length).toBe(1);
    expect(collated[0].editors.length).toBe(2);
    expect(collated[0].editors.some((e) => e.id === peer1)).toBe(true);
    expect(collated[0].editors.some((e) => e.id === peer2)).toBe(true);
  });

  it('should split sessions if there is an idle gap of > 2 minutes', () => {
    const base = 1_700_000_000_000;
    const t1 = base;
    const t2 = base + 3 * 60 * 1000;
    const t3 = base + 6 * 60 * 1000;
    const items = [
      createItem(peer1, t2, 'Edit 2', 2),
      createItem(peer1, t1, 'Edit 1', 1),
      createItem(peer1, t3, 'Edit 3', 3),
    ];

    const collated = HistoryCollator.collate(items);
    expect(collated.length).toBe(3);
    // Reverse chronological: newest session first, oldest last
    expect(collated.map((s) => s.timestamp)).toEqual([t3, t2, t1]);
    expect(collated.map((s) => s.nestedEdits[0].message)).toEqual([
      'Edit 3',
      'Edit 2',
      'Edit 1',
    ]);
  });

  it('should format timestamp === 0 genesis entries as "Initial version" and keep them separate from timed edits', () => {
    const timedAt = 1_700_000_000_000;
    const items = [
      createItem(peer1, 0, 'Genesis', 0),
      createItem(peer1, timedAt, 'Timed edit', 1),
    ];

    const collated = HistoryCollator.collate(items);
    expect(collated.length).toBe(2);
    expect(collated[0].timestamp).toBe(timedAt);
    expect(collated[0].label).not.toBe('Initial version');
    expect(collated[0].nestedEdits).toHaveLength(1);
    expect(collated[1].timestamp).toBe(0);
    expect(collated[1].label).toBe('Initial version');
    expect(collated[1].nestedEdits).toHaveLength(1);
  });

  it('should not collapse timestamp === 0 genesis items into a timed edit even within the 2-minute window', () => {
    const items = [
      createItem(peer1, 0, 'Genesis A', 0),
      createItem(peer2, 0, 'Genesis B', 1),
      createItem(peer1, 30_000, 'Early timed edit', 2),
    ];

    const collated = HistoryCollator.collate(items);
    expect(collated.length).toBe(2);
    expect(collated[0].timestamp).toBe(30_000);
    expect(collated[0].nestedEdits.map((e) => e.message)).toEqual(['Early timed edit']);
    expect(collated[1].timestamp).toBe(0);
    expect(collated[1].label).toBe('Initial version');
    expect(collated[1].nestedEdits).toHaveLength(2);
  });

  it('should split sessions if total active duration exceeds 10 minutes even without idle gaps', () => {
    const base = 1_700_000_000_000;
    const items: HistoryItem[] = [];
    // 7 edits spaced 2 minutes apart = 12 minutes total span
    for (let i = 0; i < 7; i++) {
      items.push(createItem(peer1, base + i * 2 * 60 * 1000, `Edit ${i}`, i));
    }

    const collated = HistoryCollator.collate(items);
    expect(collated.length).toBe(2);
    // Newest session first (the 12-min edit split off into its own session)
    expect(collated[0].nestedEdits.length).toBe(1);
    expect(collated[1].nestedEdits.length).toBe(6);
  });

  it('should generate consistent colors and initials', () => {
    const item = createItem(peer1, Date.now());
    const collated = HistoryCollator.collate([item]);

    const editor = collated[0].editors[0];
    expect(editor.initials).toBe('U1'); // From "User peer-1"
    expect(editor.color).toBeDefined();
    expect(editor.color.startsWith('#')).toBe(true);
  });
});

describe('HistoryService', () => {
  let localStore: InMemoryLocalStore;
  let noteStore: NoteStore;
  let vault: VaultModel;
  let service: HistoryService;
  let localUpdates: NoteLocalUpdate[];

  const mainPeer = 987654321012345n;
  const deviceId = 'devabcde12345678';

  beforeEach(() => {
    localStore = new InMemoryLocalStore();
    localUpdates = [];
    noteStore = new NoteStore({
      localStore,
      mainPeer,
      clock: createTestClock(),
      saveDebounceMs: 0,
      onLocalUpdate: (u) => localUpdates.push(u),
    });
    vault = new VaultModel(mainPeer);
    service = new HistoryService({
      noteStore,
      vault,
      logger: createNoopLogger(),
      resolveDeviceId: (peerId) => (peerId === mainPeer.toString() ? deviceId : undefined),
    });
  });

  afterEach(async () => {
    await noteStore.close();
  });

  it('formats peer names using device ID short form and falls back to peer ID short form', () => {
    expect(service.formatPeerName(mainPeer.toString())).toBe('Device devabcde');
    expect(service.formatPeerName('1122334455667788')).toBe('Device 11223344');
    expect(service.formatPeerName('42')).toBe('Device 42');
  });

  it('returns empty history for unknown notes without loading them into NoteStore cache', async () => {
    const items = await service.getNoteHistory('missing-doc');
    expect(items).toEqual([]);
    expect(noteStore.cacheSize()).toBe(0);
  });

  it('surfaces "external edit" commit messages alongside normal edits and vault history', async () => {
    const docId = 'note-external';
    const doc = await noteStore.get(docId);

    doc.getText('text').update('Initial content');
    doc.commit();

    doc.getText('text').update('Initial content\nAdded by external agent');
    doc.setNextCommitMessage('external edit');
    doc.commit();

    const history = await service.getNoteHistory(docId);
    expect(history.length).toBe(2);
    expect(history.every((h) => h.timestamp > 0)).toBe(true);

    const externalItem = history.find((h) => h.message === 'external edit');
    const normalItem = history.find((h) => h.message === 'Edited note content');
    expect(externalItem).toBeDefined();
    expect(normalItem).toBeDefined();
    expect(externalItem?.peerName).toBe('Device devabcde');
    expect(normalItem?.peerName).toBe('Device devabcde');

    const collated = await service.getCollatedNoteHistory(docId);
    expect(collated.length).toBeGreaterThanOrEqual(1);
    const allNested = collated.flatMap((s) => s.nestedEdits);
    expect(allNested.some((h) => h.message === 'external edit')).toBe(true);

    // Vault history defaults to vault.doc
    vault.createFile('Notes/a.md', 'md', docId);
    const vaultHistory = service.getHistory();
    expect(vaultHistory.length).toBeGreaterThanOrEqual(1);
    expect(vaultHistory[0].message).toBe('Synchronized vault updates');
    expect(vaultHistory[0].peerName).toBe('Device devabcde');
  });

  it('surfaces "external edit" commit messages from 3-way merged local forks', async () => {
    const docId = 'note-fork-external';
    const doc = await noteStore.get(docId);
    doc.getText('text').update('Line 1');
    doc.commit();
    const baseFrontier = doc.frontiers();

    // Simulate an external edit merged via forkAt with a bridge peer
    const fork = doc.forkAt(baseFrontier);
    const beforeForkVv = fork.version();
    fork.setPeerId(5555666677778888n);
    fork.getText('text').update('Line 1\nAgent line');
    fork.setNextCommitMessage('external edit');
    fork.commit();

    const forkOps = fork.export({ mode: 'update', from: beforeForkVv });
    await noteStore.importLocalFork(docId, forkOps);

    const history = await service.getNoteHistory(docId);
    const external = history.find((h) => h.message === 'external edit');
    expect(external).toBeDefined();
    expect(external?.peerId).toBe('5555666677778888');
    expect(external?.peerName).toBe('Device 55556666');
  });

  it('reads historical text via textAt without mutating the live document', async () => {
    const docId = 'note-text-at';
    const doc = await noteStore.get(docId);

    doc.getText('text').update('Version one');
    doc.commit();
    const f1 = doc.frontiers();

    doc.getText('text').update('Version two');
    doc.setNextCommitMessage('external edit');
    doc.commit();

    expect(await service.textAt(docId, f1)).toBe('Version one');
    expect(doc.getText('text').toString()).toBe('Version two');
    expect(await service.textAt(docId, [])).toBe('');
    expect(await service.textAt('unknown-doc', f1)).toBe('');
  });

  it('reverts a note to a frontier as a new commit preserving history and emitting a local update', async () => {
    const docId = 'note-revert';
    const doc = await noteStore.get(docId);

    doc.getText('text').update('First draft');
    doc.commit();
    const f1 = doc.frontiers();

    doc.getText('text').update('Accidental external overwrite');
    doc.setNextCommitMessage('external edit');
    doc.commit();
    const f2 = doc.frontiers();

    const historyBefore = await service.getNoteHistory(docId);
    const updatesBefore = localUpdates.length;

    const restored = await service.revert(docId, f1);
    expect(restored).toBe('First draft');
    expect(doc.getText('text').toString()).toBe('First draft');

    // Revert must advance frontiers as a brand-new commit
    const f3 = doc.frontiers();
    expect(f3).not.toEqual(f1);
    expect(f3).not.toEqual(f2);

    // Full history is preserved, including the earlier external edit and the new revert commit
    const historyAfter = await service.getNoteHistory(docId);
    expect(historyAfter.length).toBe(historyBefore.length + 1);
    expect(historyAfter[0].message).toBe('Reverted to earlier version');
    expect(historyAfter.some((h) => h.message === 'external edit')).toBe(true);

    // Reverting to the frontier recorded on a HistoryItem also works end-to-end
    const externalEntry = historyAfter.find((h) => h.message === 'external edit');
    expect(externalEntry).toBeDefined();
    expect(await service.textAt(docId, externalEntry!.frontiers)).toBe(
      'Accidental external overwrite',
    );

    // Revert emitted a local update for outbox upload
    expect(localUpdates.length).toBeGreaterThan(updatesBefore);
    expect(localUpdates[localUpdates.length - 1].docId).toBe(docId);
  });

  it('does not emit a redundant commit when reverting to a frontier with identical text', async () => {
    const docId = 'note-revert-noop';
    const doc = await noteStore.get(docId);

    doc.getText('text').update('Same text');
    doc.commit();
    const f1 = doc.frontiers();
    const updatesBefore = localUpdates.length;

    const result = await service.revert(docId, f1);
    expect(result).toBe('Same text');
    expect(localUpdates.length).toBe(updatesBefore);
    expect(doc.frontiers()).toEqual(f1);
  });

  it('throws on revert with empty frontier or unknown note', async () => {
    await expect(service.revert('missing', [{ peer: '1', counter: 0 }])).rejects.toThrow(
      'Note not found: missing',
    );
    await expect(service.revert('any', [])).rejects.toThrow('Cannot revert to an empty frontier');
  });

  it('computes semantic diffs between frontiers', async () => {
    const docId = 'note-diff';
    const doc = await noteStore.get(docId);

    doc.getText('text').update('Hello');
    doc.commit();
    const f1 = doc.frontiers();

    doc.getText('text').update('Hello world');
    doc.commit();
    const f2 = doc.frontiers();

    const diff = await service.getNoteDiff(docId, f1, f2);
    expect(diff.length).toBeGreaterThan(0);
    expect(await service.getNoteDiff('missing-doc', f1, f2)).toEqual([]);
  });

  it('keeps untimed genesis separate from timed NoteStore edits in collated history', async () => {
    const docId = 'note-genesis-and-timed';
    const gen = genesisUpdate(docId, 'Initial note text');
    const doc = await noteStore.applyGenesis(docId, gen.bytes);

    doc.getText('text').update('Initial note text\nEdited later');
    doc.commit();

    const history = await service.getNoteHistory(docId);
    expect(history).toHaveLength(2);

    const genesisItem = history.find((h) => h.timestamp === 0);
    const timedItem = history.find((h) => h.timestamp > 0);
    expect(genesisItem).toBeDefined();
    expect(genesisItem?.author).toEqual({ kind: 'initial' });
    expect(genesisItem?.peerName).toBe('Initial content');
    expect(timedItem).toBeDefined();

    const collated = await service.getCollatedNoteHistory(docId);
    expect(collated).toHaveLength(2);
    expect(collated[0].timestamp).toBeGreaterThan(0);
    expect(collated[0].label).not.toBe('Initial version');
    expect(collated[1].timestamp).toBe(0);
    expect(collated[1].label).toBe('Initial version');
  });

  it('resolves synced VaultModel device profiles with platform and falls back to deterministic Nature names', async () => {
    const profileService = new HistoryService({
      noteStore,
      vault,
      logger: createNoopLogger(),
    });

    vault.setDeviceProfile(mainPeer.toString(), 'Amber Cedar', 'desktop', 1_700_000_000_000);
    vault.setDeviceProfile('5555666677778888', 'Swift Finch', 'mobile', 1_700_000_000_100);

    const docId = 'note-named-devices';
    const doc = await noteStore.get(docId);
    doc.setRecordTimestamp(true);
    doc.getText('text').update('Written on desktop');
    doc.commit();

    const baseFrontier = doc.frontiers();
    const fork = doc.forkAt(baseFrontier);
    const beforeForkVv = fork.version();
    fork.setPeerId(5555666677778888n);
    fork.getText('text').update('Written on desktop\nEdited on mobile');
    fork.commit();
    await noteStore.importLocalFork(docId, fork.export({ mode: 'update', from: beforeForkVv }));

    const collated = await profileService.getCollatedNoteHistory(docId);
    const editors = collated.flatMap((s) => s.editors);
    const desktopEditor = editors.find((e) => e.id === mainPeer.toString());
    const mobileEditor = editors.find((e) => e.id === '5555666677778888');

    expect(desktopEditor?.name).toBe('Amber Cedar');
    expect(desktopEditor?.initials).toBe('AC');
    expect(desktopEditor?.platform).toBe('desktop');

    expect(mobileEditor?.name).toBe('Swift Finch');
    expect(mobileEditor?.initials).toBe('SF');
    expect(mobileEditor?.platform).toBe('mobile');

    // Unregistered peer gets a deterministic Nature fallback name (never "Device 135346")
    const fallback1 = profileService.resolvePeerDisplay('135346');
    const fallback2 = profileService.resolvePeerDisplay('135346');
    expect(fallback1).toEqual(fallback2);
    expect(fallback1.name).not.toMatch(/^Device /);
    expect(fallback1.platform).toBeUndefined();
  });
});
