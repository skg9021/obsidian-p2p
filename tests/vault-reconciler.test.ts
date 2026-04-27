import { VaultReconciler } from '../src/core/reconciler/vault-reconciler.service';
import { ReconciliationState } from '../src/core/reconciler/reconciliation-state';
import { VaultFilter } from '../src/core/reconciler/vault-filter';
import { IFileSystem, ISyncableDocument, IVaultWatcher } from '../src/core/interfaces';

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
jest.mock('../src/core/engine/logger.service', () => ({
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
    let state: ReconciliationState;
    let filter: VaultFilter;
    let reconciler: VaultReconciler;

    beforeEach(() => {
        jest.clearAllMocks();

        mockApp = {};

        mockFs = {
            read: jest.fn(),
            readBinary: jest.fn(),
            write: jest.fn(),
            writeBinary: jest.fn(),
            delete: jest.fn(),
            exists: jest.fn(),
            stat: jest.fn(),
            mkdir: jest.fn(),
            list: jest.fn(),
            getMarkdownFiles: jest.fn(),
            getAbstractFileByPath: jest.fn()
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
            getTreeRoots: jest.fn(),
            getNodeChildren: jest.fn(),
            getParent: jest.fn(),
            exportUpdate: jest.fn(),
            importUpdate: jest.fn()
        } as any;

        mockWatcher = {
            onEvent: jest.fn(),
            start: jest.fn(),
            stop: jest.fn(),
            ignoreNext: jest.fn()
        } as any;

        state = new ReconciliationState();
        filter = new VaultFilter();

        reconciler = new VaultReconciler(mockApp, mockFs, mockDoc, state, filter, mockWatcher);
        // Spy on getOrCreateNode and others if needed, but for applyToDisk testing we can just populate the state and mock doc methods.
    });

    describe('applyToDisk - Pure Structural Root Sync', () => {
        it('should skip write and log message if shadow node detected (Shadow Node Guard)', async () => {
            const nodeId = 'node-123';
            
            // 1. Setup mock mapping in state
            state.setMapping(nodeId, 'Test.md');

            // 2. Setup mock metadata indicating a non-empty file (has a hash different from EMPTY_HASH)
            mockDoc.getMetadata.mockReturnValue({
                filename: 'Test.md',
                type: 'file',
                hash: 'some-hash-from-registry'
            } as any);

            // 3. Mock CRDT content to be empty (simulating shadow node before NoteBlob sync)
            mockDoc.getText.mockResolvedValue('');

            // 4. Mock fs stat to return undefined (file doesn't exist yet)
            mockFs.stat.mockResolvedValue(null);

            // Execute
            await reconciler.applyToDisk(nodeId);

            // Verify
            // Expect write NOT to be called because it's a shadow node
            expect(mockFs.write).not.toHaveBeenCalled();
            // We could also assert logger was called, but testing no write is the core behavior.
        });

        it('should write converged CRDT text to disk even if actual hash mismatches stale registry hash', async () => {
            const nodeId = 'node-456';
            const staleHash = 'old-stale-hash';
            const convergedText = 'Converged text from CRDT merge';
            const actualPath = 'Converged.md';

            // 1. Setup mock mapping
            state.setMapping(nodeId, actualPath);

            // 2. Setup metadata with the stale hash
            mockDoc.getMetadata.mockReturnValue({
                filename: actualPath,
                type: 'file',
                hash: staleHash
            } as any);

            // 3. Mock the CRDT returning the successfully merged text
            mockDoc.getText.mockResolvedValue(convergedText);

            // 4. Mock the file existing on disk, but containing old text
            mockFs.stat.mockResolvedValue({ mtime: 12345, size: 10, type: 'file' } as any);
            mockFs.read.mockResolvedValue('Old text on disk');

            // Execute
            await reconciler.applyToDisk(nodeId);

            // Verify
            // It should proceed to write the new text regardless of the stale hash mismatch
            expect(mockFs.write).toHaveBeenCalledWith(actualPath, convergedText);
        });
    });
});
