import { docIdFor } from '../../src/core/model/doc-id';
import { computeView } from '../../src/core/model/tree-view';
import { VaultModel } from '../../src/core/model/vault-model';

describe('computeView (A1–A4)', () => {
  it('is strictly pure (A1): vault version vector is identical before and after', () => {
    const vault = new VaultModel(10n);
    vault.createFile('Notes/Alpha.md', 'md', 'doc-a');
    vault.createFile('Notes/alpha.md', 'md', 'doc-b');

    const vvBefore = vault.version().encode();
    const view = computeView(vault, new Set(['doc-a']));
    const vvAfter = vault.version().encode();

    expect(vvAfter).toEqual(vvBefore);
    expect(view.entries.size).toBe(2);
    expect(view.entries.get('Notes/Alpha.md')?.fetched).toBe(true);
    expect(view.entries.get('Notes/alpha (2).md')?.fetched).toBe(false);
  });

  it('A2: collapses multiple tree nodes for the same docId globally across folders and emits transition-only merge notice', () => {
    const devA = new VaultModel(1n);
    const devB = new VaultModel(2n);
    const docId = docIdFor('vault-1', 'Daily/2026-12-15.md', new Set());

    // Both devices create the same note offline
    const nodeA = devA.createFile('Daily/2026-12-15.md', 'md', docId);
    devB.createFile('Daily/2026-12-15.md', 'md', docId);
    // Device A even moves its node to another folder before syncing
    devA.move(nodeA, 'Archive', '2026-12-15-archived.md');

    const prevViewA = computeView(devA, new Set([docId]));
    expect(prevViewA.notices).toHaveLength(0);

    // Sync both ways
    devA.import(devB.export('update'));
    devB.import(devA.export('update'));

    const viewA = computeView(devA, new Set([docId]), prevViewA);
    const viewB = computeView(devB, new Set([docId]));

    // Both devices collapse to a single canonical path (peer 1 < peer 2 at lamport 2)
    expect(viewA.entries.size).toBe(1);
    expect(viewB.entries.size).toBe(1);
    expect(Array.from(viewA.entries.keys())).toEqual(Array.from(viewB.entries.keys()));

    // Notice emitted on 1 -> 2 transition (viewA), NOT on initial load without prevView (viewB)
    expect(viewA.notices).toHaveLength(1);
    expect(viewA.notices[0].kind).toBe('merged-create');
    expect(viewA.notices[0].message).toBe('Merged: created on 2 devices.');
    expect(viewB.notices).toHaveLength(0);

    // Recomputing again with viewA as prev does not re-emit the notice
    const viewA2 = computeView(devA, new Set([docId]), viewA);
    expect(viewA2.notices).toHaveLength(0);
  });

  it('A3: edit beats delete (including concurrent double-delete and binary replace) with transition-only restore notice', () => {
    const devA = new VaultModel(1n);
    const devB = new VaultModel(2n);
    const devC = new VaultModel(3n);

    devA.createFile('Plan.md', 'md', 'doc-plan');
    devA.createFile('photo.png', 'binary', 'doc-photo');
    devA.setBlob('doc-photo', 'hash-v1', 100);

    const snap = devA.export('snapshot');
    devB.import(snap);
    devC.import(snap);

    // Dev A and Dev B concurrently delete Plan.md; Dev C concurrently edits it
    devA.softDelete('doc-plan', 'dev-a');
    devB.softDelete('doc-plan', 'dev-b');
    devC.incrementLastEdit('doc-plan', 'dev-c');

    // Dev A deletes photo.png; Dev C replaces its binary content and increments lastEdit
    devA.softDelete('doc-photo', 'dev-a');
    devC.setBlob('doc-photo', 'hash-v2', 200);
    devC.incrementLastEdit('doc-photo', 'dev-c');

    // View on devA after its own deletes (before syncing devC): both hidden
    const viewDeleted = computeView(devA, new Set(['doc-plan', 'doc-photo']));
    expect(viewDeleted.entries.has('Plan.md')).toBe(false);
    expect(viewDeleted.entries.has('photo.png')).toBe(false);
    expect(viewDeleted.notices).toHaveLength(0);

    // Sync devB (still deleted)
    devA.import(devB.export('update'));
    const viewDoubleDeleted = computeView(devA, new Set(['doc-plan', 'doc-photo']), viewDeleted);
    expect(viewDoubleDeleted.entries.has('Plan.md')).toBe(false);
    expect(viewDoubleDeleted.notices).toHaveLength(0);

    // Sync devC (unseen edit restores both!)
    devA.import(devC.export('update'));
    const viewRestored = computeView(devA, new Set(['doc-plan', 'doc-photo']), viewDoubleDeleted);
    expect(viewRestored.entries.has('Plan.md')).toBe(true);
    expect(viewRestored.entries.has('photo.png')).toBe(true);
    expect(viewRestored.entries.get('photo.png')?.blobHash).toBe('hash-v2');

    const messages = viewRestored.notices.map((n) => n.message).sort();
    expect(messages).toEqual([
      'Plan.md was restored because it was edited on another device after being deleted.',
      'photo.png was restored because it was edited on another device after being deleted.',
    ]);

    // Initial startup load without previousView does NOT emit restore notices
    const startupView = computeView(devA, new Set(['doc-plan', 'doc-photo']));
    expect(startupView.entries.has('Plan.md')).toBe(true);
    expect(startupView.notices).toHaveLength(0);

    // A subsequent delete that HAS seen dev-c's edit hides Plan.md again
    devA.softDelete('doc-plan', 'dev-a');
    const viewDeletedAgain = computeView(devA, new Set(['doc-plan', 'doc-photo']), viewRestored);
    expect(viewDeletedAgain.entries.has('Plan.md')).toBe(false);
  });

  it('A4: assigns deterministic view-only suffixes for case/NFC collisions without clobbering existing names', () => {
    const devA = new VaultModel(10n);
    const devB = new VaultModel(20n);
    const devC = new VaultModel(30n);

    // Distinct docIds that end up at case/NFC-colliding paths
    devA.createFile('Caf\u00e9.md', 'md', 'doc-1');
    devB.createFile('cafe\u0301.md', 'md', 'doc-2');
    devC.createFile('CAF\u00c9.md', 'md', 'doc-3');

    // Also create a literal "Café (2).md" to ensure suffix skips already-taken names
    devA.createFile('Caf\u00e9 (2).md', 'md', 'doc-literal-2');

    devA.importBatch([devB.export('update'), devC.export('update')]);
    devB.importBatch([devA.export('update'), devC.export('update')]);

    const viewA = computeView(devA, new Set());
    const viewB = computeView(devB, new Set());

    const pathsA = Array.from(viewA.entries.keys()).sort();
    const pathsB = Array.from(viewB.entries.keys()).sort();
    expect(pathsA).toEqual(pathsB);
    expect(viewA.entries.size).toBe(4);
    expect(viewA.entries.get('Caf\u00e9.md')?.docId).toBe('doc-1');
    expect(viewA.entries.get('Caf\u00e9 (2).md')?.docId).toBe('doc-literal-2');
    // No conflict files
    for (const p of pathsA) {
      expect(p).not.toContain('(Conflict');
    }
  });

  it('shows folders when explicitly created and not deleted, or when containing a visible file', () => {
    const vault = new VaultModel(1n);
    const emptyFolder = vault.createFolder('Empty');
    const deletedFolder = vault.createFolder('Gone');
    vault.softDeleteFolder(deletedFolder);
    vault.createFile('Nested/Sub/Note.md', 'md', 'doc-n');

    const view = computeView(vault, new Set());
    expect(view.folders.has('Empty')).toBe(true);
    expect(view.folders.has('Gone')).toBe(false);
    expect(view.folders.has('Nested')).toBe(true);
    expect(view.folders.has('Nested/Sub')).toBe(true);

    vault.softDeleteFolder(emptyFolder);
    const view2 = computeView(vault, new Set(), view);
    expect(view2.folders.has('Empty')).toBe(false);
  });

  it('hides empty child folders under a soft-deleted parent folder, unless a visible file exists inside', () => {
    const vault = new VaultModel(1n);
    const parentId = vault.createFolder('Parent');
    vault.createFolder('Parent/EmptyChild');
    vault.softDeleteFolder(parentId);

    const view1 = computeView(vault, new Set());
    expect(view1.folders.has('Parent')).toBe(false);
    expect(view1.folders.has('Parent/EmptyChild')).toBe(false);

    // Adding a visible file inside restores visibility of the ancestor folders
    vault.createFile('Parent/EmptyChild/Alive.md', 'md', 'doc-alive');
    const view2 = computeView(vault, new Set(), view1);
    expect(view2.entries.has('Parent/EmptyChild/Alive.md')).toBe(true);
    expect(view2.folders.has('Parent')).toBe(true);
    expect(view2.folders.has('Parent/EmptyChild')).toBe(true);
  });

  it('A2 + A3: restores note when offline same-docId create is edited on device A and deleted on device B', () => {
    const devA = new VaultModel(1n);
    const devB = new VaultModel(2n);

    devA.createFile('Daily/2026-04-16.md', 'md', 'daily-doc');
    devA.incrementLastEdit('daily-doc', 'dev-a');

    devB.createFile('Daily/2026-04-16.md', 'md', 'daily-doc');
    devB.softDelete('daily-doc', 'dev-b');

    devA.import(devB.export('update'));
    devB.import(devA.export('update'));

    const viewA = computeView(devA, new Set(['daily-doc']));
    const viewB = computeView(devB, new Set(['daily-doc']));

    expect(viewA.entries.has('Daily/2026-04-16.md')).toBe(true);
    expect(viewB.entries.has('Daily/2026-04-16.md')).toBe(true);
  });
});
