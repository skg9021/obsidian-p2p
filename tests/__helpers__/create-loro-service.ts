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
import { LoroIdentityManager } from '../../src/core/engine/loro-identity-manager';

/**
 * Creates a fully initialized LoroService and its dependencies for testing.
 * @param app Mock or real Obsidian App
 * @param settingsOverrides Partial settings to override defaults
 */
export async function createTestLoroService(opts: { peerId?: string, vaultId?: string, settingsOverrides?: any } = {}) {
    const { peerId: optPeerId, vaultId: optVaultId, settingsOverrides = {} } = opts;
    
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

    const app = new (require('obsidian').App)();
    const plugin = { 
        manifest: { id: 'obsidian-plugin-p2p', dir: '.obsidian/plugins/test' }, 
        addStatusBarItem: () => ({ setText: () => {}, remove: () => {} }),
        saveSettings: jest.fn().mockResolvedValue(undefined)
    } as any;
    const settings = { ...DEFAULT_SETTINGS, ...settingsOverrides };
    const events = new Events();
    
    // Set unique identity for the service
    const vaultId = optVaultId || `vault-${optPeerId || Math.random().toString(36).substring(7)}`;
    LoroIdentityManager.setVaultId(vaultId);
    if (optPeerId) {
        const mockPeerIdNum = optPeerId === 'peerA' ? '1111111111111111111' : '2222222222222222222';
        localStorage.setItem(`loro-p2p-peer-id-${vaultId}`, mockPeerIdNum);
    }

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

    const noteBlob = new DocRepository(app, settings, events, mockBlobStorage);
    const treeIndex = new TreeIndexService(mockBlobStorage);
    const reconciliationState = new ReconciliationState(mockBlobStorage);
    const filter = new VaultFilter();
    const doc = new LoroSyncableDocument(loroCore, noteBlob);
    
    const makeMockRoom = () => {
        const handlers = new Map<string, (data: any, peerId: string) => void>();
        return {
            makeAction: (name: string) => {
                const get = (cb: any) => {
                    handlers.set(name, cb);
                };
                const send = (data: any, peerId: string) => {
                    // Logic to be injected by test
                };
                return [send, get];
            },
            _handlers: handlers
        };
    };

    // Mock FileSystem and Watcher
    const room = makeMockRoom();

    const fsData = new Map<string, Uint8Array>();
    const mockFs: any = {
        read: jest.fn().mockImplementation(async (path) => new TextDecoder().decode(fsData.get(path))),
        readBinary: jest.fn().mockImplementation(async (path) => fsData.get(path)),
        write: jest.fn().mockImplementation(async (path, data) => fsData.set(path, new TextEncoder().encode(data))),
        writeBinary: jest.fn().mockImplementation(async (path, data) => fsData.set(path, data)),
        delete: jest.fn().mockImplementation(async (path) => fsData.delete(path)),
        exists: jest.fn().mockImplementation(async (path) => fsData.has(path)),
        mkdir: jest.fn().mockResolvedValue(undefined),
        list: jest.fn().mockImplementation(async (path) => Array.from(fsData.keys()).filter(k => k.startsWith(path))),
        stat: jest.fn().mockImplementation(async (path) => ({ mtime: Date.now(), size: fsData.get(path)?.byteLength || 0 })),
        hash: jest.fn().mockImplementation(async (path) => 'hash-' + path),
        listRecursive: jest.fn().mockResolvedValue([])
    };

    // Bridge app.vault to mockFs for FileTransferService consistency
    const { TFile } = require('obsidian');
    app.vault.getAbstractFileByPath = (path: string) => {
        if (!fsData.has(path)) return null;
        const file = new TFile(path, path.split('.').pop() || '');
        file.stat = { mtime: Date.now(), ctime: Date.now(), size: fsData.get(path)?.byteLength || 0 };
        return file;
    };
    app.vault.readBinary = async (file: any) => {
        return mockFs.readBinary(file.path);
    };
    app.vault.modifyBinary = async (file: any, data: Uint8Array) => {
        return mockFs.writeBinary(file.path, data);
    };
    app.vault.createBinary = async (path: string, data: Uint8Array) => {
        return mockFs.writeBinary(path, data);
    };

    const network: any = {
        getPeers: jest.fn().mockReturnValue([]),
        getAdapters: jest.fn().mockReturnValue([
            { id: 'local', isConnected: () => true, getRoom: () => room }
        ]),
        broadcast: jest.fn(),
        send: jest.fn(),
        onPeerJoin: jest.fn(),
        onPeerLeave: jest.fn(),
        onMessage: jest.fn()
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
        history,
        mockBlobStorage
    );

    // Initialize WASM and sub-services
    const loro = require('loro-crdt');
    await service.initializeSubServices(loro, noteBlob);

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
        mockWatcher,
        network,
        room,
        app
    };
}
