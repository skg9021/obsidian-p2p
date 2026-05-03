import { NetworkManager } from '../src/core/engine/network-manager.service';
import { SyncOrchestrator } from '../src/core/engine/sync-orchestrator';
import { SyncMessage, INetworkAdapter, NoteLocalMeta, SystemState } from '../src/core/interfaces';
import { App, Events } from 'obsidian';
import { LoroService } from '../src/core/engine/loro.service';
import { IDocRepository, ISystemStateTracker, ITreeIndexService } from '../src/core/interfaces';

describe('Slice 3 Integration: SyncOrchestrator Manifest Handshake', () => {
    let networkManager: NetworkManager;
    let syncOrchestrator: SyncOrchestrator;
    let mockEvents: any;
    let mockLoro: any;
    let mockNoteBlob: any;
    let mockStateTracker: any;
    let mockReconciler: any;
    let mockConflictResolver: any;
    let mockState: any;
    let mockTreeIndex: any;
    let mockAdapter: any;

    beforeEach(() => {
        mockEvents = {
            on: jest.fn(),
            off: jest.fn(),
            trigger: jest.fn()
        };
        mockLoro = {
            peerIdStr: 'local-peer',
            getIDByPath: jest.fn(),
            isNodeMaterialized: jest.fn().mockReturnValue(true),
            requestReconcile: jest.fn()
        };
        
        const initialManifest = { 'init': { hash: 'init' } };
        mockNoteBlob = {
            getDoc: jest.fn(),
            importRemoteUpdate: jest.fn(),
            getNoteMeta: jest.fn(),
            buildManifest: jest.fn().mockResolvedValue(initialManifest),
            flushAll: jest.fn(),
            replaceDoc: jest.fn()
        };
        mockStateTracker = {
            getState: jest.fn().mockReturnValue(SystemState.READY),
            onStateChange: jest.fn(),
            waitUntilReady: jest.fn().mockResolvedValue(true)
        };
        mockReconciler = {
            isStable: true,
            onStabilityChange: jest.fn(),
            forceApply: jest.fn()
        };
        mockConflictResolver = {
            resolveSemanticConflicts: jest.fn()
        };
        mockState = {};
        mockTreeIndex = {};
        
        networkManager = new NetworkManager();
        mockAdapter = {
            id: 'test-adapter',
            connect: jest.fn(),
            disconnect: jest.fn(),
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            getPeers: jest.fn().mockReturnValue(['remote-peer']),
            getStatus: jest.fn().mockReturnValue('connected'),
            destroy: jest.fn()
        };
        networkManager.registerAdapter(mockAdapter);

        // @ts-ignore
        syncOrchestrator = new SyncOrchestrator(
            { workspace: { getActiveFile: jest.fn() } } as unknown as App,
            mockEvents as unknown as Events,
            mockLoro as unknown as LoroService,
            mockNoteBlob as unknown as IDocRepository,
            networkManager,
            mockStateTracker as unknown as ISystemStateTracker,
            mockReconciler,
            mockConflictResolver,
            mockState as any,
            mockTreeIndex as unknown as ITreeIndexService
        );
        syncOrchestrator.initialize();
    });

    afterEach(() => {
        syncOrchestrator.destroy();
        networkManager.destroy();
    });

    it('should handle incoming n-manifest and trigger processManifestEntry', async () => {
        const manifest: Record<string, NoteLocalMeta> = {
            'note-1': {
                hash: 'remote-hash',
                frontiers: new Uint8Array([1]),
                versionVector: new Uint8Array([1]),
                lastModified: Date.now()
            }
        };

        const msg: SyncMessage = { type: 'n-manifest', payload: manifest };

        // Simulate incoming message from adapter
        const onMessageCallback = mockAdapter.onMessage.mock.calls[0][0];
        
        // Mock local meta to trigger a request
        mockNoteBlob.getNoteMeta.mockResolvedValue(undefined);

        await onMessageCallback(msg, 'remote-peer');

        // Should have requested the note
        expect(mockAdapter.send).toHaveBeenCalledWith(
            { type: 'n-req', payload: 'note-1' },
            'remote-peer'
        );
    });

    it('should broadcast manifest via networkManager', async () => {
        const manifest = { 'note-1': { hash: 'h1' } };
        mockNoteBlob.buildManifest.mockResolvedValue(manifest);

        // Find the sync complete handler from internal handlers
        const syncCompleteHandler = mockEvents.on.mock.calls.find((call: any) => call[0] === 'loro:sync-session-complete')[1];
        
        await syncCompleteHandler();

        // We use wait for because broadcastManifest is not awaited in the handler
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(mockAdapter.broadcast).toHaveBeenCalledWith(
            { type: 'n-manifest', payload: manifest }
        );
    });

    it('should successfully exchange manifests between two orchestrators via a shared bridge', async () => {
        // Setup a second orchestrator "remote"
        const remoteAdapter = {
            id: 'test-adapter',
            connect: jest.fn(),
            disconnect: jest.fn(),
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            getPeers: jest.fn().mockReturnValue(['local-peer']),
            getStatus: jest.fn().mockReturnValue('connected'),
            destroy: jest.fn()
        };

        const remoteNetworkManager = new NetworkManager();
        remoteNetworkManager.registerAdapter(remoteAdapter);

        const remoteEvents = { on: jest.fn(), off: jest.fn(), trigger: jest.fn() };
        const remoteNoteBlob = {
            getDoc: jest.fn(),
            importRemoteUpdate: jest.fn(),
            getNoteMeta: jest.fn().mockResolvedValue(undefined), // Remote doesn't have it
            buildManifest: jest.fn().mockResolvedValue({}),
            flushAll: jest.fn(),
            replaceDoc: jest.fn()
        };

        const remoteSyncOrchestrator = new SyncOrchestrator(
            { workspace: { getActiveFile: jest.fn() } } as any,
            remoteEvents as any,
            { ...mockLoro, peerIdStr: 'remote-peer' } as any,
            remoteNoteBlob as any,
            remoteNetworkManager,
            mockStateTracker as any,
            mockReconciler,
            mockConflictResolver,
            {} as any,
            {} as any
        );
        remoteSyncOrchestrator.initialize();

        // Bridge the adapters
        const localToRemoteCb = mockAdapter.onMessage.mock.calls[0][0];
        const remoteToLocalCb = remoteAdapter.onMessage.mock.calls[0][0];

        mockAdapter.broadcast.mockImplementation((msg: SyncMessage) => remoteToLocalCb(msg, 'local-peer'));
        remoteAdapter.broadcast.mockImplementation((msg: SyncMessage) => localToRemoteCb(msg, 'remote-peer'));
        
        mockAdapter.send.mockImplementation((msg: SyncMessage, pid: string) => {
            if (pid === 'remote-peer') remoteToLocalCb(msg, 'local-peer');
        });
        remoteAdapter.send.mockImplementation((msg: SyncMessage, pid: string) => {
            if (pid === 'local-peer') localToRemoteCb(msg, 'remote-peer');
        });

        // Trigger local broadcast
        const localManifest = { 'shared-note': { hash: 'h1', frontiers: new Uint8Array([1]), versionVector: new Uint8Array([1]), lastModified: Date.now() } };
        mockNoteBlob.buildManifest.mockResolvedValue(localManifest);
        const localSyncCompleteHandler = mockEvents.on.mock.calls.find((call: any) => call[0] === 'loro:sync-session-complete')[1];
        
        await localSyncCompleteHandler();
        await new Promise(resolve => setTimeout(resolve, 50));

        // Remote should have received manifest and requested the note
        expect(remoteAdapter.send).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'n-req', payload: 'shared-note' }),
            'local-peer'
        );

        // Local should have received the request
        expect(mockEvents.trigger).toHaveBeenCalledWith(
            'note:snapshot-requested',
            'shared-note',
            'remote-peer',
            'test-adapter'
        );

        remoteSyncOrchestrator.destroy();
        remoteNetworkManager.destroy();
    });
});
