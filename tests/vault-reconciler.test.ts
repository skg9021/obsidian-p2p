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

const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('VaultReconciler (Unit)', () => {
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

    describe('applyToDisk - Pure Structural Root Sync', () => {
        it('should skip write and log message if shadow node detected (Shadow Node Guard)', async () => {
            const nodeId = 'node-123';
            const path = 'Test.md';
            
            // 1. Setup mock mapping in treeIndex
            mockTreeIndex.getIDByPath.mockReturnValue(nodeId);
            (mockTreeIndex as any).idToPath = new Map([[nodeId, path]]); 

            // 2. Setup mock metadata
            mockDoc.getMetadata.mockReturnValue({
                filename: 'Test.md',
                type: 'file',
                hash: 'some-hash-from-registry'
            } as any);

            // 3. Mock CRDT content to be empty
            mockDoc.getText.mockResolvedValue('');

            // 4. Mock fs stat to return undefined
            mockFs.stat.mockResolvedValue(undefined);

            // 5. Mock getRoots to return the node
            mockDoc.getRoots.mockReturnValue([nodeId]);
            mockDoc.getChildren.mockReturnValue([]);

            // Execute
            await reconciler.applyToDisk(nodeId);

            // Verify
            expect(mockFs.write).not.toHaveBeenCalled();
        });

        it('should write converged CRDT text to disk even if actual hash mismatches stale registry hash', async () => {
            const nodeId = 'node-456';
            const staleHash = 'old-stale-hash';
            const convergedText = 'Converged text from CRDT merge';
            const actualPath = 'Converged.md';

            // 1. Setup mock mapping
            mockTreeIndex.getIDByPath.mockReturnValue(nodeId);
            (mockTreeIndex as any).idToPath = new Map([[nodeId, actualPath]]);

            // 2. Setup metadata with the stale hash
            mockDoc.getMetadata.mockReturnValue({
                filename: actualPath,
                type: 'file',
                hash: staleHash
            } as any);

            // 3. Mock the CRDT returning the successfully merged text
            mockDoc.getText.mockResolvedValue(convergedText);

            // 4. Mock the file existing on disk
            mockFs.stat.mockResolvedValue({ mtime: 12345, size: 10 } as any);
            mockFs.read.mockResolvedValue('Old text on disk');

            // 5. Mock getRoots
            mockDoc.getRoots.mockReturnValue([nodeId]);
            mockDoc.getChildren.mockReturnValue([]);

            // Execute
            await reconciler.applyToDisk(nodeId);

            // Verify
            expect(mockFs.write).toHaveBeenCalledWith(actualPath, convergedText);
        });
    });
});
