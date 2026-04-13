import { LoroDoc } from 'loro-crdt';
import { LoroCore } from '../src/services/loro/loro-core';

describe('Two-Phase Sync: Content-Level Merge', () => {
    
    /**
     * Helper to create a peer environment with a main doc and a note doc.
     */
    async function createPeer(peerId: string) {
        const core = new LoroCore();
        const loro = await import('loro-crdt');
        await core.initialize(loro);
        // Force peer ID
        core.doc.setPeerId(BigInt(peerId));
        return core;
    }

    it('should correctly merge divergent note content using deltas', async () => {
        const coreA = await createPeer('1');
        const coreB = await createPeer('2');
        
        // 1. GENESIS: Create shared file
        const node = coreA.tree.createNode();
        const nodeId = LoroCore.stringifyID(node.id);
        
        const noteDocA = new LoroDoc();
        const textA = noteDocA.getText('text');
        textA.insert(0, 'Initial Content');
        noteDocA.commit();
        
        const initialSnapshot = noteDocA.export({ mode: 'snapshot' });
        const initialHash = 'hash-v1';
        
        coreA.vaultRegistry.set(nodeId, {
            filename: 'Shared.md',
            type: 'file',
            hash: initialHash
        });
        coreA.doc.commit();
        
        // Peer B receives genesis
        coreB.importUpdate(coreA.exportUpdate());
        const noteDocB = new LoroDoc();
        noteDocB.import(initialSnapshot);
        const textB = noteDocB.getText('text');

        // 2. OFFLINE: Both peers edit
        textA.insert(15, ' - Added by A');
        noteDocA.commit();
        
        textB.insert(15, ' - Added by B');
        noteDocB.commit();
        
        // Update registry hashes (simulating checkpoint)
        coreA.vaultRegistry.set(nodeId, { filename: 'Shared.md', type: 'file', hash: 'hash-A' });
        coreA.doc.commit();
        
        coreB.vaultRegistry.set(nodeId, { filename: 'Shared.md', type: 'file', hash: 'hash-B' });
        coreB.doc.commit();

        // 3. HANDSHAKE (Phase 1): Top-level doc merge
        // A receives B's Registry update. 
        // LoroMap is LWW, so let's say B's hash-B wins or A's update arrives later.
        coreA.importUpdate(coreB.exportUpdate());
        coreB.importUpdate(coreA.exportUpdate());
        
        // Now both registry hashes are 'hash-B' (likely, depends on timestamp)
        const currentHash = (coreA.vaultRegistry.get(nodeId) as any).hash;
        
        // 4. RECONCILIATION: Note-level sync
        // Peer A detects divergence (local note hash != registry hash)
        // Request delta from B
        const deltaFromB = noteDocB.export({ mode: 'update', from: noteDocA.version() });
        const deltaFromA = noteDocA.export({ mode: 'update', from: noteDocB.version() });
        
        // Import deltas into each other
        noteDocA.import(deltaFromB);
        noteDocB.import(deltaFromA);
        
        // 5. ASSERTIONS
        const finalA = textA.toString();
        const finalB = textB.toString();
        
        expect(finalA).toBe(finalB);
        expect(finalA).toContain('Added by A');
        expect(finalA).toContain('Added by B');
        // Validating length to ensure both concurrent edits are retained.
        expect(finalA.length).toBe('Initial Content - Added by A - Added by B'.length);

        // Snapshots should be identical
        expect(noteDocA.export({ mode: 'snapshot' })).toEqual(noteDocB.export({ mode: 'snapshot' }));
    });

    it('should keep independent files with same name separate', async () => {
        const coreA = await createPeer('1');
        const coreB = await createPeer('2');
        
        // Peer A creates Note.md
        const nodeA = coreA.tree.createNode();
        coreA.vaultRegistry.set(LoroCore.stringifyID(nodeA.id), { filename: 'Note.md', type: 'file', hash: 'hA' });
        coreA.doc.commit();
        
        // Peer B creates Note.md
        const nodeB = coreB.tree.createNode();
        coreB.vaultRegistry.set(LoroCore.stringifyID(nodeB.id), { filename: 'Note.md', type: 'file', hash: 'hB' });
        coreB.doc.commit();
        
        // Sync
        coreA.importUpdate(coreB.exportUpdate());
        
        // Verify we have two distinct nodes
        const roots = coreA.tree.roots();
        expect(Array.from(roots).length).toBe(2);
        
        const names = Array.from(roots).map(n => (coreA.vaultRegistry.get(LoroCore.stringifyID(n.id)) as any).filename);
        expect(names).toContain('Note.md');
        expect(names.filter(n => n === 'Note.md').length).toBe(2);
        
        // NoteReconciler would skip these because it scans by NodeID. 
        // ConflictResolver would then rename one of them.
    });
});
