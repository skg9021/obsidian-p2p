import { LoroSyncableDocument } from '../src/adapters/obsidian/loro-syncable-document';
import { LoroCore } from '../src/core/engine/loro-core';
import { DocRepository } from '../src/core/engine/doc-repository.service';

// We need a real Loro environment for this TDD cycle
import * as loro from 'loro-crdt';

describe('LoroSyncableDocument (TDD Hardening)', () => {
    let core: LoroCore;
    let doc: LoroSyncableDocument;
    let mockRepo: any;

    beforeEach(async () => {
        core = new LoroCore();
        await core.initialize(loro);
        
        mockRepo = {
            getDoc: jest.fn(),
            getStoredSnapshot: jest.fn(),
            storeExternalSnapshot: jest.fn(),
            computeHash: jest.fn()
        };

        doc = new LoroSyncableDocument(core, mockRepo);
        doc.initialize();
    });

    it('Behavior 1: deleteNode should be a no-op if node is already deleted', () => {
        const nodeId = doc.createNode();
        
        // First delete: should succeed
        doc.deleteNode(nodeId);
        
        // Second delete: should NOT throw "Movable Tree Error"
        // Without the guard, this would throw because Loro doesn't allow deleting a deleted node.
        expect(() => doc.deleteNode(nodeId)).not.toThrow();
    });

    it('Behavior 2: moveNode should be a no-op if node is deleted', () => {
        const nodeId = doc.createNode();
        const parentId = doc.createNode();
        
        doc.deleteNode(nodeId);
        
        // Move deleted node: should NOT throw
        expect(() => doc.moveNode(nodeId, parentId)).not.toThrow();
    });
});
