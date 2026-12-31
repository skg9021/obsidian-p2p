import { LoroDoc } from 'loro-crdt';
import { ed25519 } from '@noble/curves/ed25519';
import {
  BaseRecord,
  DiskBridge,
  DiskBridgeNotice,
  StagedBlob,
  attachmentPlaceholder,
  detectRenames,
  isPlaceholderFrontmatter,
  notePlaceholder,
  placeholderHash,
} from '../../src/core/bridge/disk-bridge';
import { MAX_BRIDGE_K, bridgePeer } from '../../src/core/members/crypto';
import { Outbox } from '../../src/core/sync/outbox';
import { sha256Hex } from '../../src/core/sync/store-utils';
import { VaultFilter } from '../../src/core/bridge/vault-filter';
import { NoteLocalUpdate, NoteStore } from '../../src/core/model/note-store';
import { computeView } from '../../src/core/model/tree-view';
import { VaultModel } from '../../src/core/model/vault-model';
import { Clock, EditorPort, Random } from '../../src/core/ports';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { MemoryDisk } from '../../src/core/testing/memory-disk';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class SimpleClock implements Clock {
  private t = 1000;
  now(): number {
    return this.t;
  }
  setTimeout(_fn: () => void, _ms: number): unknown {
    return 1;
  }
  clearTimeout(_handle: unknown): void {
    // no-op
  }
}

class DeterministicRandom implements Random {
  private counter = 1;
  bytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = (this.counter++ * 37) & 0xff;
    }
    return out;
  }
}

class FakeEditor implements EditorPort {
  public ignored: string[] = [];
  public openPaths = new Set<string>();

  ignoreNext(path: string): void {
    this.ignored.push(path);
  }

  isEditorOpen(path: string): boolean {
    return this.openPaths.has(path);
  }
}

function createHarness(peerId = 100n, deviceId = 'dev-desktop', publicKey?: Uint8Array) {
  const localStore = new InMemoryLocalStore();
  const disk = new MemoryDisk();
  const editor = new FakeEditor();
  const clock = new SimpleClock();
  const random = new DeterministicRandom();
  const keyBytes = publicKey ?? ed25519.getPublicKey(new Uint8Array(32).fill(Number(peerId & 0xffn) || 1));
  const vault = new VaultModel(peerId);
  const localUpdates: NoteLocalUpdate[] = [];
  const notices: DiskBridgeNotice[] = [];
  const stagedBlobs: StagedBlob[] = [];
  const fetched = new Set<string>();

  const noteStore = new NoteStore({
    localStore,
    mainPeer: peerId,
    clock,
    onLocalUpdate: (u) => localUpdates.push(u),
  });

  const bridge = new DiskBridge({
    vaultId: 'vault-1',
    deviceId,
    publicKey: keyBytes,
    vault,
    noteStore,
    disk,
    localStore,
    editor,
    random,
    onStageBlob: (s) => {
      stagedBlobs.push(s);
    },
    onNotice: (n) => notices.push(n),
    onFetched: (id) => fetched.add(id),
  });

  return {
    localStore,
    disk,
    editor,
    clock,
    random,
    publicKey: keyBytes,
    vault,
    noteStore,
    bridge,
    localUpdates,
    notices,
    stagedBlobs,
    fetched,
  };
}

describe('DiskBridge (G4, A5, D4)', () => {
  it('merges external disk edit after remote import via forkAt without reverting remote changes and tags "external edit"', async () => {
    const h = createHarness(100n, 'dev-desktop');

    // Initial note created on disk
    h.disk.simulateExternalEdit('Ideas.md', encoder.encode('Line 1\nLine 2\n'));
    await h.bridge.startupScan();

    const base = await h.localStore.get<BaseRecord>('bases', 'Ideas.md');
    expect(base).toBeDefined();
    const docId = base!.docId;

    // Phone makes a remote edit while desktop Obsidian is closed
    const desktopDoc = await h.noteStore.get(docId);
    const phoneDoc = new LoroDoc();
    phoneDoc.setPeerId(200n);
    phoneDoc.import(desktopDoc.export({ mode: 'snapshot' }));
    phoneDoc.getText('text').insert(0, 'Phone header\n');
    phoneDoc.commit();

    // Desktop imports phone's remote edit before scanning disk
    await h.noteStore.importUpdate(docId, phoneDoc.export({ mode: 'update' }));

    // Meanwhile an external agent appended a paragraph to Ideas.md on desktop disk
    h.disk.simulateExternalEdit(
      'Ideas.md',
      encoder.encode('Line 1\nLine 2\nAgent paragraph\n'),
    );

    const updatesBefore = h.localUpdates.length;
    await h.bridge.startupScan();

    const mergedText = (await h.noteStore.get(docId)).getText('text').toString();
    expect(mergedText).toContain('Phone header');
    expect(mergedText).toContain('Line 1');
    expect(mergedText).toContain('Agent paragraph');

    // Disk was updated with the merged text and local update was emitted for upload
    const onDisk = decoder.decode((await h.disk.read('Ideas.md'))!);
    expect(onDisk).toBe(mergedText);
    expect(h.localUpdates.length).toBeGreaterThan(updatesBefore);
    expect(h.localUpdates[h.localUpdates.length - 1].bridgeK).toBeUndefined();

    // Commit message is tagged "external edit"
    const allChanges = Array.from(desktopDoc.getAllChanges().values()).flat();
    expect(allChanges.some((c) => c.message === 'external edit')).toBe(true);
    await h.noteStore.close();
  });

  it('uses deterministic bridgePeer(publicKey, k) and threads bridgeK into NoteLocalUpdate and Outbox', async () => {
    const h = createHarness(100n, 'dev-desktop');
    const outbox = new Outbox(h.localStore, h.clock);

    h.disk.simulateExternalEdit('Notes.md', encoder.encode('Alpha\n'));
    await h.bridge.startupScan();

    const base = (await h.localStore.get<BaseRecord>('bases', 'Notes.md'))!;
    const doc = await h.noteStore.get(base.docId);

    // mainPeer makes another commit past base.frontier
    doc.getText('text').insert(0, 'MainPrefix ');
    doc.commit();

    // First external forked merge picks k = 1
    h.disk.simulateExternalEdit('Notes.md', encoder.encode('Alpha\nExternalSuffix'));
    await h.bridge.startupScan();

    const merged = doc.getText('text').toString();
    expect(merged).toContain('MainPrefix');
    expect(merged).toContain('ExternalSuffix');
    const expectedPeer1 = bridgePeer(h.publicKey, 1);
    expect(doc.version().get(expectedPeer1.toString() as `${number}`)).toBeDefined();
    const forkUpdate1 = h.localUpdates[h.localUpdates.length - 1];
    expect(forkUpdate1.bridgeK).toBe(1);

    // Persist through Outbox and verify bridgeK round-trips
    await outbox.append({ docId: forkUpdate1.docId, bytes: forkUpdate1.bytes, bridgeK: forkUpdate1.bridgeK });
    expect((await outbox.peekAll())[0].bridgeK).toBe(1);

    // Second forked merge on the same doc skips used k = 1 and picks k = 2
    doc.getText('text').insert(0, 'SecondMain ');
    doc.commit();
    h.disk.simulateExternalEdit('Notes.md', encoder.encode(merged + '\nSecondExternal'));
    await h.bridge.startupScan();

    const expectedPeer2 = bridgePeer(h.publicKey, 2);
    expect(doc.version().get(expectedPeer2.toString() as `${number}`)).toBeDefined();
    expect(h.localUpdates[h.localUpdates.length - 1].bridgeK).toBe(2);
    await h.noteStore.close();
  });

  it('pickBridgePeer skips mainPeer collisions and throws RangeError when all 4,096 bridge peers are taken', async () => {
    const pub = ed25519.getPublicKey(new Uint8Array(32).fill(7));
    const peer1 = bridgePeer(pub, 1);
    const h = createHarness(peer1, 'dev-collide', pub);
    const emptyDoc = new LoroDoc();

    // k = 1 collides with mainPeer, so k = 2 is returned
    expect(h.bridge.pickBridgePeer(emptyDoc)).toEqual({ peer: bridgePeer(pub, 2), k: 2 });

    // k = 1..4095 taken -> returns k = 4096; all 4096 taken -> throws RangeError
    const taken = new Set<string>();
    for (let k = 1; k < MAX_BRIDGE_K; k++) {
      taken.add(bridgePeer(pub, k).toString());
    }
    const fakeDoc = { version: () => ({ get: (p: string) => (taken.has(p) ? 1 : undefined) }) } as unknown as LoroDoc;
    expect(h.bridge.pickBridgePeer(fakeDoc)).toEqual({ peer: bridgePeer(pub, MAX_BRIDGE_K), k: MAX_BRIDGE_K });

    taken.add(bridgePeer(pub, MAX_BRIDGE_K).toString());
    expect(() => h.bridge.pickBridgePeer(fakeDoc)).toThrow(RangeError);
    await h.noteStore.close();
  });

  it('detectRenames (A5): unique hash -> rename; duplicate/modified -> delete + create; delete/create only', () => {
    const mkBase = (path: string, docId: string, hash: string): BaseRecord => ({
      path,
      docId,
      kind: 'md',
      hash,
      placeholder: false,
    });

    // Unique match -> rename
    const r1 = detectRenames(
      [mkBase('a.md', 'doc-a', 'h1')],
      [{ path: 'b.md', hash: 'h1' }],
    );
    expect(r1.renames).toHaveLength(1);
    expect(r1.renames[0].base.docId).toBe('doc-a');
    expect(r1.renames[0].newPath).toBe('b.md');
    expect(r1.deletes).toHaveLength(0);
    expect(r1.creates).toHaveLength(0);

    // Duplicate disappeared hash -> delete + create (ambiguous)
    const r2 = detectRenames(
      [mkBase('a1.md', 'doc-1', 'dup'), mkBase('a2.md', 'doc-2', 'dup')],
      [{ path: 'b1.md', hash: 'dup' }],
    );
    expect(r2.renames).toHaveLength(0);
    expect(r2.deletes).toHaveLength(2);
    expect(r2.creates).toHaveLength(1);

    // Modified and moved (different hash) -> delete + create
    const r3 = detectRenames(
      [mkBase('old.md', 'doc-old', 'h-old')],
      [{ path: 'new.md', hash: 'h-new' }],
    );
    expect(r3.renames).toHaveLength(0);
    expect(r3.deletes).toHaveLength(1);
    expect(r3.creates).toHaveLength(1);

    // Delete only & create only
    const r4 = detectRenames([mkBase('gone.md', 'doc-gone', 'h-g')], []);
    expect(r4.deletes).toHaveLength(1);
    expect(r4.renames).toHaveLength(0);

    const r5 = detectRenames([], [{ path: 'fresh.md', hash: 'h-f' }]);
    expect(r5.creates).toHaveLength(1);
    expect(r5.renames).toHaveLength(0);
  });

  it('A5 end-to-end: external rename preserves docId and history on startupScan', async () => {
    const h = createHarness(10n, 'dev-1');
    h.disk.simulateExternalEdit('Old/Note.md', encoder.encode('Unique note content'));
    await h.bridge.startupScan();

    const oldBase = (await h.localStore.get<BaseRecord>('bases', 'Old/Note.md'))!;
    h.disk.simulateExternalRename('Old/Note.md', 'New/Renamed.md');
    await h.bridge.startupScan();

    expect(await h.localStore.get('bases', 'Old/Note.md')).toBeUndefined();
    const newBase = (await h.localStore.get<BaseRecord>('bases', 'New/Renamed.md'))!;
    expect(newBase.docId).toBe(oldBase.docId);

    const view = computeView(h.vault, h.fetched);
    expect(view.entries.has('New/Renamed.md')).toBe(true);
    expect(view.entries.get('New/Renamed.md')?.docId).toBe(oldBase.docId);
    expect(view.entries.has('Old/Note.md')).toBe(false);
    await h.noteStore.close();
  });

  it('enforces strictly read-only placeholders: never uploaded, modified bytes preserved on fetch, copied placeholder ignored', async () => {
    const h = createHarness(10n, 'dev-1');

    // Vault has an unfetched note and an unfetched attachment
    h.vault.createFile('Remote.md', 'md', 'doc-remote');
    h.vault.createFile('pic.png', 'binary', 'doc-pic');
    h.vault.setBlob('doc-pic', 'blob-hash-1', 50);

    const viewUnfetched = computeView(h.vault, new Set());
    await h.bridge.applyView(viewUnfetched);

    // Placeholders written with deterministic bytes/hashes
    const noteOnDisk = (await h.disk.read('Remote.md'))!;
    expect(sha256Hex(noteOnDisk)).toBe(placeholderHash('doc-remote', 'md'));
    expect(isPlaceholderFrontmatter(noteOnDisk)).toBe(true);

    const picOnDisk = (await h.disk.read('pic.png'))!;
    expect(picOnDisk.length).toBe(0);
    expect(sha256Hex(picOnDisk)).toBe(placeholderHash('doc-pic', 'binary'));

    // User edits the unfetched placeholder on disk
    const userEdit = encoder.encode('User scribbled on placeholder');
    h.disk.simulateExternalEdit('Remote.md', userEdit);
    await h.bridge.onDiskChange('Remote.md');

    // Nothing uploaded or read into CRDT, notice emitted
    expect(h.localUpdates).toHaveLength(0);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0].message).toBe(
      'Remote.md was not downloaded yet; edits to placeholders are not synced.',
    );

    // Even when the note is later fetched, applyView refuses to clobber user's modified bytes
    const remoteDoc = await h.noteStore.get('doc-remote');
    remoteDoc.getText('text').insert(0, 'Real remote content');
    remoteDoc.commit();
    const viewFetched = computeView(h.vault, new Set(['doc-remote']));
    await h.bridge.applyView(viewFetched);

    const stillOnDisk = decoder.decode((await h.disk.read('Remote.md'))!);
    expect(stillOnDisk).toBe('User scribbled on placeholder');

    // Copied placeholder frontmatter at a new path is ignored and never uploaded
    h.disk.simulateExternalEdit('CopiedPlaceholder.md', notePlaceholder('doc-remote'));
    await h.bridge.onDiskChange('CopiedPlaceholder.md');
    expect(await h.localStore.get('bases', 'CopiedPlaceholder.md')).toBeUndefined();
    expect(h.vault.getTreeNodes().some((n) => n.name === 'CopiedPlaceholder.md')).toBe(false);

    await h.noteStore.close();
  });

  it('handles real zero-byte attachments (placeholder: false) and stages binary blobs', async () => {
    const h = createHarness(10n, 'dev-1');
    h.disk.simulateExternalEdit('empty.bin', attachmentPlaceholder());
    await h.bridge.onDiskChange('empty.bin');

    const base = (await h.localStore.get<BaseRecord>('bases', 'empty.bin'))!;
    expect(base).toBeDefined();
    expect(base.placeholder).toBe(false);
    expect(base.kind).toBe('binary');
    expect(h.stagedBlobs).toHaveLength(1);
    expect(h.stagedBlobs[0].blobBytes.length).toBe(0);

    // Updating the binary stages the new blob
    h.disk.simulateExternalEdit('empty.bin', new Uint8Array([1, 2, 3, 4]));
    await h.bridge.onDiskChange('empty.bin');
    expect(h.stagedBlobs).toHaveLength(2);
    expect(h.stagedBlobs[1].blobBytes).toEqual(new Uint8Array([1, 2, 3, 4]));

    await h.noteStore.close();
  });

  it('VaultFilter excludes p2p-diagnostics-*.json and internal folders', () => {
    const filter = new VaultFilter();
    expect(filter.isSyncable('Notes/Hello.md')).toBe(true);
    expect(filter.isSyncable('p2p-diagnostics-2026-12-20.json')).toBe(false);
    expect(filter.isSyncable('sub/p2p-diagnostics-123.json')).toBe(false);
    expect(filter.isSyncable('.obsidian/workspace.json')).toBe(false);
    expect(filter.isSyncable('.trash/old.md')).toBe(false);
    expect(filter.isSyncable('.git/HEAD')).toBe(false);
  });

  it('applyView preserves unmerged external edits across a concurrent remote rename', async () => {
    const h = createHarness(10n, 'dev-1');
    await h.disk.write('Old.md', encoder.encode('Base line\n'));
    await h.bridge.onDiskChange('Old.md');
    const base = (await h.localStore.get<BaseRecord>('bases', 'Old.md'))!;
    const nodeId = h.vault.getTreeNodes().find((n) => n.docId === base.docId)!.id;

    // External tool edits Old.md on disk (no watcher event yet)
    h.disk.simulateExternalEdit('Old.md', encoder.encode('Base line\nLocal external line\n'));

    // Concurrently a remote device renames Old.md -> New.md
    h.vault.move(nodeId, '', 'New.md');
    const view = computeView(h.vault, new Set([base.docId]));
    await h.bridge.applyView(view);

    // Old.md is removed, New.md has the merged external edit
    expect(await h.disk.read('Old.md')).toBeNull();
    const newText = decoder.decode((await h.disk.read('New.md'))!);
    expect(newText).toContain('Base line');
    expect(newText).toContain('Local external line');

    await h.noteStore.close();
  });

  it('applyView preserves unmerged external edits when a note is concurrently deleted remotely', async () => {
    const h = createHarness(10n, 'dev-1');
    await h.disk.write('KeepMe.md', encoder.encode('Initial\n'));
    await h.bridge.onDiskChange('KeepMe.md');
    const base = (await h.localStore.get<BaseRecord>('bases', 'KeepMe.md'))!;
    const updatesBefore = h.localUpdates.length;

    // External tool edits KeepMe.md before remote delete arrives
    h.disk.simulateExternalEdit('KeepMe.md', encoder.encode('Initial\nImportant local edit\n'));

    // Remote device soft-deletes KeepMe.md so it disappears from the view
    h.vault.softDelete(base.docId, 'dev-remote');
    const view = computeView(h.vault, new Set([base.docId]));
    expect(view.entries.has('KeepMe.md')).toBe(false);

    await h.bridge.applyView(view);

    // Edit is merged into CRDT (emitting local update for upload/A3 restore) and file is NOT deleted
    expect(h.localUpdates.length).toBeGreaterThan(updatesBefore);
    const doc = await h.noteStore.get(base.docId);
    expect(doc.getText('text').toString()).toContain('Important local edit');
    const onDisk = await h.disk.read('KeepMe.md');
    expect(onDisk).not.toBeNull();
    expect(decoder.decode(onDisk!)).toContain('Important local edit');

    await h.noteStore.close();
  });

  it('applyView preserves unmerged external edits on fetched binary files instead of overwriting', async () => {
    const h = createHarness(10n, 'dev-1');
    await h.disk.write('asset.bin', new Uint8Array([1, 2, 3]));
    await h.bridge.onDiskChange('asset.bin');
    const base = (await h.localStore.get<BaseRecord>('bases', 'asset.bin'))!;
    const stagedBefore = h.stagedBlobs.length;

    // External tool modifies asset.bin on disk before applyView runs
    const localNewBytes = new Uint8Array([9, 8, 7, 6]);
    h.disk.simulateExternalEdit('asset.bin', localNewBytes);

    const view = computeView(h.vault, new Set([base.docId]));
    await h.bridge.applyView(view);

    // Local binary bytes are preserved and staged rather than overwritten
    expect(await h.disk.read('asset.bin')).toEqual(localNewBytes);
    expect(h.stagedBlobs.length).toBe(stagedBefore + 1);
    expect(h.stagedBlobs[h.stagedBlobs.length - 1].blobBytes).toEqual(localNewBytes);

    await h.noteStore.close();
  });
});
