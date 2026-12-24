import { VaultModel } from '../../src/core/model/vault-model';

describe('VaultModel', () => {
  it('creates files with nested folders, reuses existing folders, and populates registry', () => {
    const model = new VaultModel(101n);
    const id1 = model.createFile('Projects/Alpha/Spec.md', 'md', 'doc-spec');
    const id2 = model.createFile('projects/alpha/Notes.md', 'md', 'doc-notes');

    expect(id1).not.toBe(id2);
    expect(model.hasDocId('doc-spec')).toBe(true);
    expect(model.hasDocId('doc-notes')).toBe(true);

    const nodes = model.getTreeNodes();
    const folders = nodes.filter((n) => n.kind === 'folder');
    // Only 2 folders: Projects and Alpha (case-folded reuse)
    expect(folders).toHaveLength(2);

    const specEntry = model.getRegistryEntry('doc-spec');
    expect(specEntry).toBeDefined();
    expect(specEntry?.kind).toBe('md');
    expect(specEntry?.deleted).toEqual({});
    expect(specEntry?.lastEdit).toEqual({});
  });

  it('softDelete captures seenEdits snapshot, preserves tree node and registry, and keeps concurrent deletes', () => {
    const devA = new VaultModel(1n);
    const devB = new VaultModel(2n);

    devA.createFile('Plan.md', 'md', 'doc-plan');
    devA.incrementLastEdit('doc-plan', 'dev-a');
    devB.import(devA.export('snapshot'));

    // Concurrent soft deletes by dev-a and dev-b
    devA.softDelete('doc-plan', 'dev-a');
    devB.softDelete('doc-plan', 'dev-b');

    devA.import(devB.export('update'));
    devB.import(devA.export('update'));

    // Node is never removed from tree
    expect(devA.getTreeNodes().filter((n) => n.docId === 'doc-plan')).toHaveLength(1);
    expect(devA.hasDocId('doc-plan')).toBe(true);

    const entry = devA.getRegistryEntry('doc-plan');
    expect(Object.keys(entry?.deleted ?? {}).sort()).toEqual(['dev-a', 'dev-b']);
    expect(entry?.deleted['dev-a'].seenEdits).toEqual({ 'dev-a': 1 });
    expect(entry?.deleted['dev-b'].seenEdits).toEqual({ 'dev-a': 1 });
  });

  it('supports move, softDeleteFolder, setBlob, and subscribeLocalUpdates', () => {
    const model = new VaultModel(42n);
    const updates: Uint8Array[] = [];
    const unsub = model.subscribeLocalUpdates((bytes) => updates.push(bytes));

    const folderId = model.createFolder('Archive');
    const fileId = model.createFile('Inbox/img.png', 'binary', 'doc-img');
    model.setBlob('doc-img', 'deadbeef', 1024);
    model.move(fileId, 'Assets/Images', 'hero.png');
    model.softDeleteFolder(folderId);

    unsub();

    expect(updates.length).toBeGreaterThanOrEqual(5);
    const entry = model.getRegistryEntry('doc-img');
    expect(entry?.kind).toBe('binary');
    expect(entry?.blobHash).toBe('deadbeef');
    expect(entry?.size).toBe(1024);

    const nodes = model.getTreeNodes();
    const imgNode = nodes.find((n) => n.id === fileId);
    expect(imgNode?.name).toBe('hero.png');
    const archiveNode = nodes.find((n) => n.id === folderId);
    expect(archiveNode?.deleted).toBe(true);
  });

  it('preserves both lastEdit and deleted when two offline devices concurrently create the same docId', () => {
    const devA = new VaultModel(1n);
    const devB = new VaultModel(2n);

    // Offline same-path creates with identical deterministic docId (A2 / CUJ 3)
    devA.createFile('Daily/2026-04-16.md', 'md', 'same-doc');
    devA.incrementLastEdit('same-doc', 'dev-a');

    devB.createFile('Daily/2026-04-16.md', 'md', 'same-doc');
    devB.softDelete('same-doc', 'dev-b');

    devA.import(devB.export('update'));
    devB.import(devA.export('update'));

    const entryA = devA.getRegistryEntry('same-doc');
    const entryB = devB.getRegistryEntry('same-doc');

    expect(entryA?.lastEdit).toEqual({ 'dev-a': 1 });
    expect(Object.keys(entryA?.deleted ?? {})).toEqual(['dev-b']);
    expect(entryB?.lastEdit).toEqual({ 'dev-a': 1 });
    expect(Object.keys(entryB?.deleted ?? {})).toEqual(['dev-b']);
  });

  it('stores, deduplicates, and syncs cosmetic device profiles across vaults', () => {
    const desktop = new VaultModel(1001n);
    const mobile = new VaultModel(2002n);

    const updates: Uint8Array[] = [];
    const unsub = desktop.subscribeLocalUpdates((bytes) => updates.push(bytes));

    expect(desktop.setDeviceProfile('1001', 'Amber Cedar', 'desktop', 1_700_000_000_000)).toBe(true);
    // Identical name + platform must be a no-op (no extra commit)
    expect(desktop.setDeviceProfile('1001', 'Amber Cedar', 'desktop', 1_700_000_005_000)).toBe(false);
    expect(updates).toHaveLength(1);

    // Renaming emits an update
    expect(desktop.setDeviceProfile('1001', 'Work Laptop', 'desktop', 1_700_000_010_000)).toBe(true);
    expect(updates).toHaveLength(2);
    unsub();

    expect(mobile.setDeviceProfile('2002', 'Swift Finch', 'mobile', 1_700_000_002_000)).toBe(true);

    desktop.import(mobile.export('snapshot'));
    mobile.import(desktop.export('snapshot'));

    expect(desktop.getDeviceProfile('1001')).toEqual({
      peerId: '1001',
      name: 'Work Laptop',
      platform: 'desktop',
      updatedAt: 1_700_000_010_000,
    });
    expect(desktop.getDeviceProfile('2002')).toEqual({
      peerId: '2002',
      name: 'Swift Finch',
      platform: 'mobile',
      updatedAt: 1_700_000_002_000,
    });
    expect(mobile.getAllDeviceProfiles().size).toBe(2);
    expect(desktop.getDeviceProfile('unknown-peer')).toBeUndefined();
  });
});
