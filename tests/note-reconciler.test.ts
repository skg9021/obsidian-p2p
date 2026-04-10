import { NoteReconciler } from '../src/services/loro/note-reconciler.service';
import { LoroCore } from '../src/services/loro/loro-core';
import { createTestLoroService } from './__helpers__/create-loro-service';
import { LoroDoc } from 'loro-crdt';

// Mock obsidian
jest.mock('obsidian', () => ({
    App: jest.fn(),
    Plugin: class {},
    Notice: jest.fn(),
    debounce: (fn: any) => fn,
    Platform: { isMobile: false },
    normalizePath: (p: string) => p,
    Events: class { 
        trigger = jest.fn();
        on = jest.fn();
    }
}));

describe('NoteReconciler (Unit)', () => {
    let core: LoroCore;
    let reconciler: NoteReconciler;
    let mockNoteBlob: any;
    let mockEvents: any;
    let mockIndex: any;

    beforeEach(async () => {
        jest.clearAllMocks();
        
        core = new LoroCore();
        const loro = await import('loro-crdt');
        await core.initialize(loro);

        mockEvents = {
            trigger: jest.fn(),
            on: jest.fn(),
        };

        mockNoteBlob = {
            getDoc: jest.fn(),
            getVV: jest.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
            computeHash: jest.fn(),
            storeExternalSnapshot: jest.fn(),
        };

        mockIndex = {
            getPath: jest.fn().mockReturnValue('Test.md'),
        };

        reconciler = new NoteReconciler(core, mockIndex, mockNoteBlob, mockEvents as any);
    });

    it('should detect divergent notes and trigger reconcile-request', async () => {
        // 1. Setup a node in the tree and registry
        const node = core.tree.createNode();
        const nodeId = LoroCore.stringifyID(node.id);
        core.vaultRegistry.set(nodeId, {
            filename: 'Test.md',
            type: 'file',
            hash: 'remote-hash'
        });
        core.doc.commit();

        // 2. Setup mock behavior for the local note blob
        const mockDoc = new LoroDoc();
        mockNoteBlob.getDoc.mockResolvedValue(mockDoc);
        mockNoteBlob.computeHash.mockResolvedValue('local-hash'); // different from 'remote-hash'

        // 3. Scan
        const result = await reconciler.scanAndRequestMerges();

        // 4. Assertions
        expect(result).toBe(true);
        expect(mockEvents.trigger).toHaveBeenCalledWith('note:reconcile-request', nodeId, expect.any(Uint8Array));
        expect(reconciler.isReadyForDiskSync()).toBe(false);
    });

    it('should skip notes that are already in sync', async () => {
        const node = core.tree.createNode();
        const nodeId = LoroCore.stringifyID(node.id);
        core.vaultRegistry.set(nodeId, {
            filename: 'Test.md',
            type: 'file',
            hash: 'same-hash'
        });
        core.doc.commit();

        const mockDoc = new LoroDoc();
        mockNoteBlob.getDoc.mockResolvedValue(mockDoc);
        mockNoteBlob.computeHash.mockResolvedValue('same-hash');

        const result = await reconciler.scanAndRequestMerges();

        expect(result).toBe(false);
        expect(mockEvents.trigger).not.toHaveBeenCalled();
        expect(reconciler.isReadyForDiskSync()).toBe(true);
    });

    it('should merge remote delta and update registry on response', async () => {
        // 1. Start a reconciliation
        const node = core.tree.createNode();
        const nodeId = LoroCore.stringifyID(node.id);
        core.vaultRegistry.set(nodeId, { filename: 'Test.md', type: 'file', hash: 'remote' });
        core.doc.commit();
        
        mockNoteBlob.getDoc.mockResolvedValue(new LoroDoc());
        mockNoteBlob.computeHash.mockResolvedValueOnce('local').mockResolvedValueOnce('merged');
        
        await reconciler.scanAndRequestMerges();
        
        // 2. Handle a response
        const remoteUpdate = new LoroDoc().export({ mode: 'update' });
        await reconciler.handleMergeResponse(nodeId, remoteUpdate);

        // 3. Assertions
        const finalMeta = core.vaultRegistry.get(nodeId) as any;
        expect(finalMeta.hash).toBe('merged');
        expect(reconciler.isReadyForDiskSync()).toBe(true);
        expect(mockNoteBlob.storeExternalSnapshot).toHaveBeenCalledWith('merged', expect.any(Uint8Array));
    });

    it('should timeout and unblock applyToDisk after the configured limit', async () => {
        // Mock Date.now to control time
        const realDateNow = Date.now;
        let currentTime = 10000;
        Date.now = jest.fn(() => currentTime);

        const node = core.tree.createNode();
        const nodeId = LoroCore.stringifyID(node.id);
        core.vaultRegistry.set(nodeId, { filename: 'Test.md', type: 'file', hash: 'rem' });
        core.doc.commit();
        mockNoteBlob.getDoc.mockResolvedValue(new LoroDoc());
        mockNoteBlob.computeHash.mockResolvedValue('loc');

        await reconciler.scanAndRequestMerges();
        expect(reconciler.isReadyForDiskSync()).toBe(false);

        // Advance time by 6 seconds (default timeout is 5s)
        currentTime += 6000;

        expect(reconciler.isReadyForDiskSync()).toBe(true);

        // Cleanup
        Date.now = realDateNow;
    });
});
