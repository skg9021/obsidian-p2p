import { computeView } from '../../src/core/model/tree-view';
import { VaultModel } from '../../src/core/model/vault-model';
import { Clock } from '../../src/core/ports';
import {
  MIRROR_INDEX_PATH,
  MirrorIndexPayload,
  writeMirror,
} from '../../src/core/sync/compactor';
import { mirrorKey } from '../../src/core/sync/envelope';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';

const decoder = new TextDecoder();

function makeClock(initial = 500_000): Clock {
  return {
    now: () => initial,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  };
}

describe('MirrorWriter (writeMirror)', () => {
  it('writes fetched markdown notes at view disk paths, skips placeholders, and writes _index.json', async () => {
    const vaultId = 'mirrorvault00001';
    const store = new InMemoryObjectStore();
    const localStore = new InMemoryLocalStore();
    const clock = makeClock();

    const vault = new VaultModel(100n);
    vault.createFile('Notes/Alpha.md', 'md', 'doc-alpha');
    vault.createFile('Notes/Placeholder.md', 'md', 'doc-placeholder');
    vault.createFile('Assets/logo.png', 'binary', 'doc-logo');

    // Only doc-alpha is fetched; doc-placeholder is unfetched (placeholder)
    const fetched = new Set<string>(['doc-alpha', 'doc-logo']);
    const view = computeView(vault, fetched);

    const textByDocId = new Map<string, string>([
      ['doc-alpha', '# Alpha\nHello mirror'],
      // Even if text were somehow supplied for an unfetched doc, mirror MUST skip it
      ['doc-placeholder', 'p2p-sync: placeholder'],
    ]);

    const res1 = await writeMirror({
      vaultId,
      view,
      textByDocId,
      objectStore: store,
      localStore,
      clock,
    });

    expect(res1.writtenPaths).toEqual(['Notes/Alpha.md']);
    expect(res1.livePaths).toEqual(['Notes/Alpha.md']);

    const alphaBytes = await store.get(mirrorKey(vaultId, 'Notes/Alpha.md'));
    expect(alphaBytes).not.toBeNull();
    expect(decoder.decode(alphaBytes!)).toBe('# Alpha\nHello mirror');

    // Unfetched placeholder and binary attachment must NOT be mirrored
    expect(await store.get(mirrorKey(vaultId, 'Notes/Placeholder.md'))).toBeNull();
    expect(await store.get(mirrorKey(vaultId, 'Assets/logo.png'))).toBeNull();

    // _index.json lists live mirrored paths
    const idxBytes = await store.get(mirrorKey(vaultId, MIRROR_INDEX_PATH));
    expect(idxBytes).not.toBeNull();
    const idx = JSON.parse(decoder.decode(idxBytes!)) as MirrorIndexPayload;
    expect(idx.paths).toEqual(['Notes/Alpha.md']);

    // Second call with unchanged text does not rewrite Notes/Alpha.md
    const res2 = await writeMirror({
      vaultId,
      view,
      textByDocId,
      objectStore: store,
      localStore,
      clock,
    });
    expect(res2.writtenPaths).toEqual([]);

    // Updating text overwrites mirror/Notes/Alpha.md (overwrites allowed under mirror/ only)
    textByDocId.set('doc-alpha', '# Alpha\nUpdated content');
    const res3 = await writeMirror({
      vaultId,
      view,
      textByDocId,
      objectStore: store,
      localStore,
      clock,
    });
    expect(res3.writtenPaths).toEqual(['Notes/Alpha.md']);
    const updatedBytes = await store.get(mirrorKey(vaultId, 'Notes/Alpha.md'));
    expect(decoder.decode(updatedBytes!)).toBe('# Alpha\nUpdated content');
  });

  it('uses view collision suffixes and leaves stale mirror paths intact (no deletion in R1)', async () => {
    const vaultId = 'mirrorvault00002';
    const store = new InMemoryObjectStore();
    const localStore = new InMemoryLocalStore();
    const clock = makeClock();

    const vault = new VaultModel(100n);
    vault.createFile('Daily.md', 'md', 'doc-1');
    vault.createFile('daily.md', 'md', 'doc-2'); // A4 case-folded collision -> daily (2).md

    const fetched = new Set<string>(['doc-1', 'doc-2']);
    const view1 = computeView(vault, fetched);
    const textByDocId = new Map<string, string>([
      ['doc-1', 'first'],
      ['doc-2', 'second'],
    ]);

    const res1 = await writeMirror({
      vaultId,
      view: view1,
      textByDocId,
      objectStore: store,
      localStore,
      clock,
    });

    expect(res1.livePaths).toEqual(['Daily.md', 'daily (2).md']);
    expect(decoder.decode((await store.get(mirrorKey(vaultId, 'daily (2).md')))!)).toBe('second');

    // Soft-delete doc-2 -> removed from _index.json, but stale mirror file is NOT deleted in R1
    vault.softDelete('doc-2', 'dev-a');
    const view2 = computeView(vault, fetched);
    const res2 = await writeMirror({
      vaultId,
      view: view2,
      textByDocId,
      objectStore: store,
      localStore,
      clock,
    });

    expect(res2.livePaths).toEqual(['Daily.md']);
    const idx = JSON.parse(
      decoder.decode((await store.get(mirrorKey(vaultId, MIRROR_INDEX_PATH)))!),
    ) as MirrorIndexPayload;
    expect(idx.paths).toEqual(['Daily.md']);
    // Stale mirror file still exists (zero bucket deletes in R1)
    expect(await store.get(mirrorKey(vaultId, 'daily (2).md'))).not.toBeNull();
  });
});
