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
            modify: jest.fn().mockResolvedValue(undefined),
            create: jest.fn().mockResolvedValue(undefined),
            createFolder: jest.fn().mockResolvedValue(undefined),
            getAbstractFileByPath: jest.fn().mockReturnValue(null),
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
import { DEFAULT_SETTINGS } from '../src/settings';

describe('LoroTree Synchronization', () => {
    let app: any;
    let serviceA: LoroService;
    let serviceB: LoroService;

    beforeEach(async () => {
        jest.clearAllMocks();
        app = new (require('obsidian').App)();
        serviceA = new LoroService(app, { ...DEFAULT_SETTINGS, enableDebugLogs: false });
        serviceB = new LoroService(app, { ...DEFAULT_SETTINGS, enableDebugLogs: false });
        
        await serviceA.initialize();
        await serviceB.initialize();
    });

    it('should resolve concurrent name collisions by renaming on disk', async () => {
        // 1. Peer A creates "Conflict.md"
        // @ts-ignore
        (serviceA as any).getOrCreateNode('Conflict.md', false);
        serviceA.doc.commit();

        // 2. Peer B creates "Conflict.md" independently
        // @ts-ignore
        (serviceB as any).getOrCreateNode('Conflict.md', false);
        serviceB.doc.commit();

        // 3. Sync B into A
        const updateB = serviceB.exportUpdate();
        serviceA.importUpdate(updateB);

        // 4. Force apply to disk (triggers collision resolution)
        await serviceA.applyToDisk();

        // 5. Verify results
        const allPaths = serviceA.getAllNodePaths();
        const paths = Array.from(allPaths.keys());
        
        expect(paths.length).toBe(2);
        expect(paths).toContain('Conflict.md');
        expect(paths).toContain('Conflict (Conflict 1).md');
    });

    it('should handle nested directory renames across peers', async () => {
        // 1. Create structure: A/B/Note.md
        // @ts-ignore
        (serviceA as any).getOrCreateNode('A/B/Note.md', false);
        serviceA.doc.commit();

        // 2. Sync to B
        serviceB.importUpdate(serviceA.exportUpdate());
        await serviceB.applyToDisk();

        // 3. Peer A renames 'A' to 'NewA'
        const roots = (serviceA.tree as any).roots();
        const nodeA = Array.from(roots).find((n: any) => n.data.get('name') === 'A') as any;
        expect(nodeA).toBeDefined();
        
        nodeA.data.set('name', 'NewA');
        serviceA.doc.commit();

        // 4. Sync A -> B
        serviceB.importUpdate(serviceA.exportUpdate());
        await serviceB.applyToDisk();

        const bPaths = serviceB.getAllNodePaths();
        expect(Array.from(bPaths.keys())).toContain('NewA/B/Note.md');
        expect(Array.from(bPaths.keys())).not.toContain('A/B/Note.md');
    });

    it('should sync binary files using hashes in the tree', async () => {
        const hash = 'sha256-mock-hash';
        
        // 1. Peer A creates a binary node with a hash
        // @ts-ignore
        serviceA.getOrCreateNode('image.png', false, hash);
        serviceA.doc.commit();

        // 2. Sync A -> B
        serviceB.importUpdate(serviceA.exportUpdate());
        
        // 3. Verify B has the node with the correct hash
        const bAllPaths = serviceB.getAllNodePaths();
        const nodeId = bAllPaths.get('image.png');
        expect(nodeId).toBeDefined();

        const nodeB = serviceB.tree.getNodeByID(nodeId!);
        expect(nodeB?.data.get('hash')).toBe(hash);
        expect(nodeB?.data.get('type')).toBe('file');
    });
});
