// Mock strategy files entirely to avoid trystero dependency issues in Jest
jest.mock('../src/services/strategies/local-strategy', () => ({
    LocalStrategy: class { 
        id = 'local'; 
        initialize() {} 
        connect() {} 
        disconnect() {} 
        destroy() {} 
        isConnected() { return false; } 
        getPeers() { return []; } 
        onPeerUpdate() {} 
        onStatusChanged() {} 
        getUnderlyingProvider() { return null; } 
    }
}));
jest.mock('../src/services/strategies/mqtt-strategy', () => ({
    MqttStrategy: class { 
        id = 'mqtt'; 
        initialize() {} 
        connect() {} 
        disconnect() {} 
        destroy() {} 
        isConnected() { return false; } 
        getPeers() { return []; } 
        onPeerUpdate() {} 
        onStatusChanged() {} 
        getUnderlyingProvider() { return null; } 
    }
}));

// Mock obsidian
jest.mock('obsidian', () => ({
    App: jest.fn().mockImplementation(() => ({
        vault: {
            read: jest.fn().mockResolvedValue(''),
            readBinary: jest.fn().mockResolvedValue(new ArrayBuffer(0)),
            modify: jest.fn().mockResolvedValue(undefined),
            create: jest.fn().mockResolvedValue(undefined),
            createFolder: jest.fn().mockResolvedValue(undefined),
            getAbstractFileByPath: jest.fn().mockReturnValue(null),
            getAllLoadedFiles: jest.fn().mockReturnValue([]),
            getMarkdownFiles: jest.fn().mockReturnValue([]),
            adapter: {
                writeBinary: jest.fn().mockResolvedValue(undefined)
            }
        }
    })),
    Plugin: class {},
    ItemView: class {},
    TFile: class TFile {
        path: string;
        extension: string;
        constructor(path: string, extension: string) {
            this.path = path;
            this.extension = extension;
        }
    },
    TAbstractFile: class TAbstractFile {},
    Notice: jest.fn(),
    debounce: (fn: any) => fn,
    Platform: { isMobile: false },
    normalizePath: (p: string) => p,
    PluginSettingTab: class {},
    Setting: class {
        setName() { return this; }
        setDesc() { return this; }
        addText() { return this; }
        addToggle() { return this; }
        addDropdown() { return this; }
    }
}));

import { LoroService } from '../src/services/loro.service';
import { LoroCore } from '../src/services/loro/loro-core';
import { createTestLoroService } from './__helpers__/create-loro-service';

describe('LoroTree Synchronization', () => {
    let app: any;
    let serviceA: LoroService;
    let serviceB: LoroService;
    let coreA: LoroCore;
    let coreB: LoroCore;

    beforeEach(async () => {
        jest.clearAllMocks();
        app = new (require('obsidian').App)();
        
        const resultA = await createTestLoroService(app);
        const resultB = await createTestLoroService(app);
        
        serviceA = resultA.service;
        coreA = resultA.core;
        serviceB = resultB.service;
        coreB = resultB.core;
    });

    it('should resolve concurrent name collisions by renaming in registry', async () => {
        // 1. Peer A creates "Conflict.md"
        // @ts-ignore - accessing private service.sync (VaultSyncService)
        (serviceA as any).sync.getOrCreateNode('Conflict.md', false);
        coreA.doc.commit();

        // 2. Peer B creates "Conflict.md" independently
        // @ts-ignore
        (serviceB as any).sync.getOrCreateNode('Conflict.md', false);
        coreB.doc.commit();

        // 3. Sync B into A
        const updateB = coreB.exportUpdate();
        coreA.importUpdate(updateB);

        // 4. Force apply to disk (triggers collision resolution)
        await (serviceA as any).conflict.resolveSemanticConflicts();
        await serviceA.applyToDisk();

        // 5. Verify results via TreeIndexService
        // @ts-ignore
        const indexA = (serviceA as any).index;
        const nodeA1 = indexA.getNodeByPath('Conflict.md');
        
        // One node should be Conflict.md, the other should be renamed
        // Since both have same hash ('mock-hash') they won't trigger the rename unless they have different hashes?
        // Wait, ConflictResolver.resolveSemanticConflicts checks if hashes differ.
        
        // Let's force different hashes for the collision test
        const resultA2 = await createTestLoroService(app);
        const resultB2 = await createTestLoroService(app);
        serviceA = resultA2.service;
        coreA = resultA2.core;
        serviceB = resultB2.service;
        coreB = resultB2.core;

        // @ts-ignore
        const nodeA_Conflict = (serviceA as any).sync.getOrCreateNode('Conflict.png', false);
        const nodeIdStrA = LoroCore.stringifyID(nodeA_Conflict.id);
        const metaA = coreA.vaultRegistry.get(nodeIdStrA) as any;
        coreA.vaultRegistry.set(nodeIdStrA, { ...metaA, hash: 'hash-A' });
        coreA.doc.commit();

        // @ts-ignore
        const nodeB_Conflict = (serviceB as any).sync.getOrCreateNode('Conflict.png', false);
        const nodeIdStrB = LoroCore.stringifyID(nodeB_Conflict.id);
        const metaB = coreB.vaultRegistry.get(nodeIdStrB) as any;
        coreB.vaultRegistry.set(nodeIdStrB, { ...metaB, hash: 'hash-B' });
        coreB.doc.commit();

        coreA.importUpdate(coreB.exportUpdate());
        await (serviceA as any).conflict.resolveSemanticConflicts();
        await serviceA.applyToDisk();

        const allNodes = coreA.tree.roots();
        const names = Array.from(allNodes).map(node => {
            const meta = coreA.vaultRegistry.get(LoroCore.stringifyID(node.id)) as any;
            return meta.filename;
        });

        expect(names.length).toBe(2);
        expect(names).toContain('Conflict.png');
        // Conflict suffix is now " (Conflict - PeerID8)"
        const conflictName = names.find(n => n.includes('(Conflict - '));
        expect(conflictName).toBeDefined();
    });

    it('should handle nested directory renames across peers', async () => {
        // 1. Create structure: A/B/Note.md
        // @ts-ignore
        (serviceA as any).sync.getOrCreateNode('A/B/Note.md', false);
        coreA.doc.commit();

        // 2. Sync to B
        coreB.importUpdate(coreA.exportUpdate());
        await serviceB.applyToDisk();

        // 3. Peer A renames 'A' to 'NewA'
        // @ts-ignore
        const nodeA = (serviceA as any).index.getNodeByPath('A');
        expect(nodeA).toBeDefined();
        
        const nodeId = LoroCore.stringifyID(nodeA.id);
        const meta = coreA.vaultRegistry.get(nodeId) as any;
        coreA.vaultRegistry.set(nodeId, { ...meta, filename: 'NewA' });
        coreA.doc.commit();

        // 4. Sync A -> B
        coreB.importUpdate(coreA.exportUpdate());
        await serviceB.applyToDisk();

        // @ts-ignore
        const nodeNewA = (serviceB as any).index.getNodeByPath('NewA/B/Note.md');
        expect(nodeNewA).toBeDefined();
    });

    it('should sync binary files using hashes in the registry', async () => {
        const hash = 'sha256-mock-hash';
        
        // 1. Peer A creates a binary node with a hash
        // @ts-ignore
        const nodeA_Image = (serviceA as any).sync.getOrCreateNode('image.png', false);
        const nodeIdStrA_Img = LoroCore.stringifyID(nodeA_Image.id);
        const metaA_Img = coreA.vaultRegistry.get(nodeIdStrA_Img) as any;
        coreA.vaultRegistry.set(nodeIdStrA_Img, { ...metaA_Img, hash: hash });
        coreA.doc.commit();

        // 2. Sync A -> B
        coreB.importUpdate(coreA.exportUpdate());
        await serviceB.applyToDisk(); // Update index
        
        // 3. Verify B has the node with the correct hash in registry
        // @ts-ignore
        const nodeId = (serviceB as any).index.getIDByPath('image.png');
        expect(nodeId).toBeDefined();

        const meta = coreB.vaultRegistry.get(nodeId!) as any;
        expect(meta.hash).toBe(hash);
        expect(meta.type).toBe('file');
    });

    it('should successfully sync a file that was deleted and then re-added at the same path', async () => {
        const filename = 're-added.png';
        const hash1 = 'hash-1';
        const hash2 = 'hash-2';

        // @ts-ignore
        const node1 = (serviceA as any).sync.getOrCreateNode(filename, false);
        const nodeIdStr1 = LoroCore.stringifyID(node1.id);
        const meta1 = coreA.vaultRegistry.get(nodeIdStr1) as any;
        coreA.vaultRegistry.set(nodeIdStr1, { ...meta1, hash: hash1 });
        coreA.doc.commit();

        // 2. Sync to Peer B
        coreB.importUpdate(coreA.exportUpdate());
        await serviceB.applyToDisk();
        
        // @ts-ignore
        const nodeId1 = (serviceB as any).index.getIDByPath(filename);
        expect(nodeId1).toBeDefined();

        // 3. Peer A deletes the node
        // @ts-ignore
        (serviceA as any).sync.handleLocalDelete(filename);
        coreA.doc.commit();

        // 4. Sync deletion to Peer B
        coreB.importUpdate(coreA.exportUpdate());
        await serviceB.applyToDisk();
        
        // @ts-ignore
        const nodeIdAfterDelete = (serviceB as any).index.getIDByPath(filename);
        expect(nodeIdAfterDelete).toBeUndefined();

        // @ts-ignore
        const node2 = (serviceA as any).sync.getOrCreateNode(filename, false);
        const nodeIdStr2 = LoroCore.stringifyID(node2.id);
        const meta2_A = coreA.vaultRegistry.get(nodeIdStr2) as any;
        coreA.vaultRegistry.set(nodeIdStr2, { ...meta2_A, hash: hash2 });
        coreA.doc.commit();

        // 6. Sync re-addition to Peer B
        coreB.importUpdate(coreA.exportUpdate());
        await serviceB.applyToDisk();

        // 7. Verify B has the NEW node
        // @ts-ignore
        const nodeId2 = (serviceB as any).index.getIDByPath(filename);
        expect(nodeId2).toBeDefined();
        expect(nodeId2).not.toBe(nodeId1);

        const meta2 = coreB.vaultRegistry.get(nodeId2!) as any;
        expect(meta2.hash).toBe(hash2);
    });

    it('should coalesce multiple requestReconcile calls into at most 2 passes', async () => {
        // @ts-ignore
        const applyToDiskSpy = jest.spyOn((serviceA as any).sync, 'applyToDisk');
        
        // Fire 5 rapid reconcile requests
        serviceA.requestReconcile();
        serviceA.requestReconcile();
        serviceA.requestReconcile();
        serviceA.requestReconcile();
        serviceA.requestReconcile();
        
        // Wait for all reconciliation to complete
        // Since it's async promise-based without timers, it should resolve in the next microtasks
        await new Promise(resolve => setTimeout(resolve, 50));
        
        // At most 2 calls: the initial + 1 trailing
        expect(applyToDiskSpy.mock.calls.length).toBeLessThanOrEqual(2);
        expect(applyToDiskSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    });
});
