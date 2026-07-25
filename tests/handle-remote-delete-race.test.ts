import { VaultReconciler } from '../src/core/reconciler/vault-reconciler.service';
import { ReconciliationState } from '../src/core/reconciler/reconciliation-state';
import { VaultFilter } from '../src/core/reconciler/vault-filter';
import { IFileSystem, ISyncableDocument, IVaultWatcher, IMappingStorage, ITreeIndexService } from '../src/core/interfaces';
import { logger } from '../src/utils/logger';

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

describe('VaultReconciler Deletion Race', () => {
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

        mockApp = {
            workspace: {
                getActiveFile: jest.fn()
            }
        };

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
            getRoots: jest.fn().mockReturnValue([]),
            getChildren: jest.fn().mockReturnValue([]),
            getParent: jest.fn(),
            exportUpdate: jest.fn(),
            importUpdate: jest.fn(),
            findNodeByFilename: jest.fn(),
            transact: jest.fn().mockImplementation(async (cb) => await cb()),
            getAllRegistryNodeIds: jest.fn().mockReturnValue([])
        } as any;

        mockWatcher = {
            onEvent: jest.fn(),
            start: jest.fn(),
            stop: jest.fn(),
            ignoreNext: jest.fn()
        } as any;

        mockMappingStorage = {
            getMapping: jest.fn(),
            putMapping: jest.fn().mockResolvedValue(undefined),
            deleteMapping: jest.fn().mockResolvedValue(undefined),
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

    it('should NOT throw and NOT mark node dirty if delete fails with ENOENT (Race Condition)', async () => {
        const nodeId = 'deleted-node-123';
        const path = 'DeletedFile.md';

        // 1. Setup mock mapping in both storage and state
        mockMappingStorage.getAllMappings.mockResolvedValue(new Map([[path, nodeId]]));
        state.setMapping(nodeId, path);
        
        // 2. Setup mock metadata to return undefined (indicating deletion in CRDT)
        mockDoc.getMetadata.mockReturnValue(undefined);
        mockDoc.getAllRegistryNodeIds.mockReturnValue([]);

        // 3. Mock fs.exists to return true (race: file exists at check time)
        mockFs.exists.mockResolvedValue(true);

        // 4. Mock fs.delete to throw ENOENT (race: file disappears before delete call)
        const enoentError = new Error('ENOENT: no such file or directory');
        (enoentError as any).code = 'ENOENT';
        mockFs.delete.mockRejectedValue(enoentError);

        // Execute reconciliation (full scan)
        await reconciler.applyToDisk();

        // Should NOT log error about failing to trash (since we expect to handle it gracefully)
        const errorCalls = (logger.error as jest.Mock).mock.calls;
        const deletionErrorCall = errorCalls.find(call => call[0] && typeof call[0] === 'string' && call[0].includes('Failed to trash file'));
        expect(deletionErrorCall).toBeUndefined();

        // Should NOT mark node in error state
        const setErrorSpy = jest.spyOn(state, 'setError');
        expect(setErrorSpy).not.toHaveBeenCalled();

        // Should successfully cleanup mapping since deletion is considered done (file is gone)
        expect(mockMappingStorage.deleteMapping).toHaveBeenCalledWith(path);
        expect(mockTreeIndex.deleteCache).toHaveBeenCalledWith(path);
    });
});
