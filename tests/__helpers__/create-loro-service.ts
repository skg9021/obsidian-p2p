import { Events } from 'obsidian';
import { LoroService } from '../../src/core/engine/loro.service';
import { LoroCore } from '../../src/core/engine/loro-core';
import { VaultReconciler } from '../../src/core/reconciler/vault-reconciler.service';
import { ConflictResolver } from '../../src/core/engine/conflict-resolver';
import { PresenceService } from '../../src/core/engine/presence.service';
import { HistoryService } from '../../src/core/engine/history.service';
import { ReconciliationState } from '../../src/core/reconciler/reconciliation-state';
import { VaultFilter } from '../../src/core/reconciler/vault-filter';
import { DocRepository } from '../../src/core/engine/doc-repository.service';
import { TreeIndexService } from '../../src/core/engine/tree-index.service';
import { LoroSyncableDocument } from '../../src/adapters/obsidian/loro-syncable-document';
import { DEFAULT_SETTINGS } from '../../src/settings-types';

/**
 * Creates a fully initialized LoroService and its dependencies for testing.
 * @param app Mock or real Obsidian App
 * @param settingsOverrides Partial settings to override defaults
 */
export async function createTestLoroService(app: any, settingsOverrides: any = {}, vaultId?: string) {
    // Mock localStorage for Peer ID management in Node/Jest environment
    if (typeof localStorage === 'undefined') {
        const mockStorage = new Map<string, string>();
        (global as any).localStorage = {
            getItem: (key: string) => mockStorage.get(key) || null,
            setItem: (key: string, value: string) => mockStorage.set(key, value),
            removeItem: (key: string) => mockStorage.delete(key),
            clear: () => mockStorage.clear(),
        };
    }

    if (vaultId) {
        const { LoroIdentityManager } = require('../../src/core/engine/loro-identity-manager');
        LoroIdentityManager.setVaultId(vaultId);
    }

    const settings = { ...DEFAULT_SETTINGS, ...settingsOverrides };
    const events = new Events();
    const loroCore = new LoroCore();
    
    // Mock Blob Storage for testing
    const snapshots = new Map<string, Uint8Array>();
    const metadata = new Map<string, any>();
    const mappings = new Map<string, string>();

    const mockBlobStorage: any = {
        initialize: jest.fn().mockResolvedValue(undefined),
        load: jest.fn().mockImplementation(async (id) => snapshots.get(id)),
        save: jest.fn().mockImplementation(async (id, data) => snapshots.set(id, data)),
        remove: jest.fn().mockImplementation(async (id) => snapshots.delete(id)),
        clear: jest.fn().mockImplementation(async () => {
            snapshots.clear();
            metadata.clear();
            mappings.clear();
        }),
        destroy: jest.fn().mockResolvedValue(undefined),
        getNoteMeta: jest.fn().mockImplementation(async (id) => metadata.get(id)),
        putNoteMeta: jest.fn().mockImplementation(async (id, meta) => metadata.set(id, meta)),
        getAllNoteMeta: jest.fn().mockImplementation(async () => new Map(metadata)),
        deleteNoteMeta: jest.fn().mockImplementation(async (id) => metadata.delete(id)),
        getMapping: jest.fn().mockImplementation(async (path) => mappings.get(path)),
        putMapping: jest.fn().mockImplementation(async (path, nodeId) => mappings.set(path, nodeId)),
        deleteMapping: jest.fn().mockImplementation(async (path) => mappings.delete(path)),
        getAllMappings: jest.fn().mockImplementation(async () => new Map(mappings)),
    };

    const plugin = { 
        manifest: { dir: '.obsidian/plugins/test' }, 
        addStatusBarItem: () => ({ setText: () => {}, remove: () => {} }),
        saveSettings: jest.fn().mockResolvedValue(undefined)
    } as any;

    const noteBlob = new DocRepository(app, settings, events, mockBlobStorage);
    const treeIndex = new TreeIndexService(mockBlobStorage);
    const reconciliationState = new ReconciliationState(mockBlobStorage);
    const filter = new VaultFilter();
    const doc = new LoroSyncableDocument(loroCore, noteBlob);
    
    // Mock FileSystem and Watcher
    const mockFs: any = {
        read: jest.fn(),
        readBinary: jest.fn(),
        write: jest.fn(),
        writeBinary: jest.fn(),
        delete: jest.fn(),
        exists: jest.fn(),
        mkdir: jest.fn(),
        list: jest.fn(),
        stat: jest.fn(),
        hash: jest.fn()
    };
    
    const mockWatcher: any = {
        onEvent: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        ignoreNext: jest.fn(),
        destroy: jest.fn()
    };

    const reconciler = new VaultReconciler(app, mockFs, doc, reconciliationState, treeIndex, mockBlobStorage, filter, mockWatcher);
    const presence = new PresenceService(loroCore);
    const history = new HistoryService(loroCore, presence);
    const conflict = new ConflictResolver(loroCore, settings, noteBlob, reconciliationState);

    const service = new LoroService(
        app,
        plugin,
        settings,
        events,
        loroCore,
        reconciler,
        treeIndex,
        conflict,
        presence,
        history
    );

    // Initialize WASM and sub-services
    const loro = require('loro-crdt');
    await service.initializeSubServices(loro);

    // Initialize what can be initialized without real WASM in some environments,
    // though in these tests we assume 'loro-crdt' is available via jest-environment.
    await reconciliationState.initialize();

    return {
        service, // legacy name compat
        core: loroCore, // legacy name compat
        loroService: service,
        loroCore,
        reconciler,
        presence,
        history,
        conflict,
        noteBlob,
        reconciliationState,
        events,
        treeIndex,
        mockBlobStorage,
        mockFs,
        mockWatcher
    };
}
