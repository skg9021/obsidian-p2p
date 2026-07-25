import { VaultReconciler } from '../src/core/reconciler/vault-reconciler.service';
import { ReconciliationState } from '../src/core/reconciler/reconciliation-state';
import { VaultFilter } from '../src/core/reconciler/vault-filter';
import { IFileSystem, ISyncableDocument, IVaultWatcher, IMappingStorage, ITreeIndexService } from '../src/core/interfaces';

// Mock obsidian
jest.mock('obsidian', () => ({
    App: jest.fn(),
    Plugin: class {},
    Notice: jest.fn(),
    debounce: (fn: any) => fn,
    Platform: { isMobile: false },
    normalizePath: (p: string) => p,
}));

// Mock logger
jest.mock('../src/utils/logger', () => ({
    logger: {
        info: jest.fn(),
        debug: jest.fn(),
        error: jest.fn(),
        warn: jest.fn()
    }
}));

describe('VaultReconciler Deletion Bugs Repro', () => {
    let mockApp: any;
    let mockFs: jest.Mocked<IFileSystem>;
    let mockDoc: jest.Mocked<ISyncableDocument>;
    let mockWatcher: jest.Mocked<IVaultWatcher>;
    let mockMappingStorage: jest.Mocked<IMappingStorage>;
    let mockTreeIndex: jest.Mocked<ITreeIndexService>;
    let state: ReconciliationState;
    let filter: VaultFilter;
    let reconciler: VaultReconciler;

    beforeEach(() => {
        jest.clearAllMocks();

        mockApp = { workspace: { getActiveFile: jest.fn() } };
        mockFs = {
            read: jest.fn(),
            readBinary: jest.fn(),
            write: jest.fn(),
            writeBinary: jest.fn(),
            delete: jest.fn(),
            exists: jest.fn(),
            stat: jest.fn(),
            mkdir: jest.fn(),
            listRecursive: jest.fn(),
            hash: jest.fn()
        } as any;

        mockDoc = {
            onRemoteChange: jest.fn(),
            getMetadata: jest.fn(),
            getText: jest.fn(),
            getBinary: jest.fn(),
            setText: jest.fn(),
            setBinary: jest.fn(),
            deleteNode: jest.fn(),
            deleteMetadata: jest.fn(),
            moveNode: jest.fn(),
            setMetadata: jest.fn(),
            createNode: jest.fn(),
            getRoots: jest.fn(),
            getChildren: jest.fn(),
            getParent: jest.fn(),
            exportUpdate: jest.fn(),
            importUpdate: jest.fn(),
            findNodeByFilename: jest.fn(),
            transact: jest.fn().mockImplementation(async (cb) => await cb())
        } as any;

        mockWatcher = {
            onEvent: jest.fn(),
            start: jest.fn(),
            stop: jest.fn(),
            ignoreNext: jest.fn()
        } as any;

        mockMappingStorage = {
            getMapping: jest.fn(),
            putMapping: jest.fn(),
            deleteMapping: jest.fn(),
            getAllMappings: jest.fn().mockResolvedValue(new Map())
        } as any;

        mockTreeIndex = {
            getIDByPath: jest.fn(),
            getPath: jest.fn(),
            getCachedPath: jest.fn(),
            updateCache: jest.fn(),
            deleteCache: jest.fn(),
            clearCache: jest.fn(),
            syncCache: jest.fn(),
            getNodeById: jest.fn(),
            getNodeByPath: jest.fn()
        } as any;

        state = new ReconciliationState(mockMappingStorage);
        filter = new VaultFilter();

        reconciler = new VaultReconciler(mockApp, mockFs, mockDoc, state, mockTreeIndex, mockMappingStorage, filter, mockWatcher);
    });

    it('REPRO: Movable Tree Error on double deletion', async () => {
        const nodeId = 'deleted-node-123';
        const path = 'folder/file.md';

        // Simulate the fix: the doc should check isDeleted and NOT throw

        mockTreeIndex.getIDByPath.mockReturnValue(nodeId);

        const deleteEvent = { type: 'delete' as const, path };
        
        // This SHOULD NOT throw anymore
        await (reconciler as any).handleLocalEvent(deleteEvent);
        expect(mockDoc.deleteNode).toHaveBeenCalledTimes(1);
    });

    it('REPRO: Descentant mappings persist when parent folder is deleted (Propagation Failure)', async () => {
        const folderId = 'folder-node';
        const fileId = 'file-node';
        const folderPath = 'MyFolder';
        const filePath = 'MyFolder/MyFile.md';

        const mappings = new Map([
            [folderPath, folderId],
            [filePath, fileId]
        ]);
        mockMappingStorage.getAllMappings.mockResolvedValue(mappings);
        mockTreeIndex.getIDByPath.mockImplementation((path) => mappings.get(path));

        // CRITICAL: Parent is deleted, so children are unreachable via tree traversal
        mockDoc.getChildren.mockReturnValue([]); 

        // Execute local deletion of folder (simulating Peer A side or manual delete triggering recursive cleanup)
        await (reconciler as any).recursivelyCleanupMapping(folderId);

        // Current behavior: Only folder mapping is deleted. File mapping remains (ZOMBIE).
        expect(mockTreeIndex.deleteCache).toHaveBeenCalledWith(folderPath);
        
        // THIS SHOULD pass in a correct implementation:
        expect(mockTreeIndex.deleteCache).toHaveBeenCalledWith(filePath);
    });
});
