
import { SyncOrchestrator } from '../src/core/engine/sync-orchestrator';
import { SyncMessage, INetworkManager, SystemState } from '../src/core/interfaces';
import { Events } from 'obsidian';

describe('SyncOrchestrator Multiplexing', () => {
    let orchestrator: SyncOrchestrator;
    let mockApp: any;
    let mockEvents: any;
    let mockLoro: any;
    let mockNoteBlob: any;
    let mockNetworkManager: any;
    let mockStateTracker: any;
    let mockReconciler: any;
    let mockConflictResolver: any;
    let mockState: any;
    let mockTreeIndex: any;

    beforeEach(() => {
        mockApp = { workspace: { getActiveFile: jest.fn(), offref: jest.fn() } };
        mockEvents = new Events();
        mockLoro = {
            importUpdate: jest.fn(),
            importSnapshot: jest.fn(),
            peerIdStr: 'local-peer',
            refreshPeerList: jest.fn(),
            ephemeral: {
                subscribe: jest.fn().mockReturnValue(() => {}),
                get: jest.fn().mockReturnValue({ name: 'Test' }),
                set: jest.fn(),
                getAllStates: jest.fn().mockReturnValue({})
            },
            getIDByPath: jest.fn(),
            isNodeMaterialized: jest.fn().mockReturnValue(true)
        };
        mockNoteBlob = {
            importRemoteUpdate: jest.fn(),
            getDoc: jest.fn(),
            getNoteMeta: jest.fn(),
            buildManifest: jest.fn().mockResolvedValue({}),
            flushAll: jest.fn().mockResolvedValue(undefined)
        };
        mockNetworkManager = {
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn()
        };
        mockStateTracker = {
            getState: jest.fn().mockReturnValue(SystemState.READY),
            onStateChange: jest.fn()
        };
        mockReconciler = { isStable: true, onStabilityChange: jest.fn() };
        mockConflictResolver = { resolveSemanticConflicts: jest.fn() };
        mockState = {};
        mockTreeIndex = {};

        orchestrator = new SyncOrchestrator(
            mockApp,
            mockEvents,
            mockLoro,
            mockNoteBlob,
            mockNetworkManager,
            mockStateTracker,
            mockReconciler,
            mockConflictResolver,
            mockState,
            mockTreeIndex
        );

        orchestrator.initialize();
        mockNetworkManager.broadcast.mockClear();
        mockNetworkManager.send.mockClear();
    });

    afterEach(() => {
        orchestrator.destroy();
    });

    it('should route "update" messages to loro.importUpdate', () => {
        const onMessageCb = mockNetworkManager.onMessage.mock.calls[0][0];
        const payload = new Uint8Array([1, 2, 3]);
        
        onMessageCb({ type: 'update', payload }, 'peer1', 'adapter1');
        
        expect(mockLoro.importUpdate).toHaveBeenCalledWith(payload);
    });

    it('should route "cursor" messages to handlePresence', () => {
        const onMessageCb = mockNetworkManager.onMessage.mock.calls[0][0];
        const payload = { id: 'peer1', selection: { anchor: 0, head: 0 }, activeFile: 'note.md' };
        
        onMessageCb({ type: 'cursor', payload }, 'peer1', 'adapter1');
        
        // handlePresence updates ephemeral store
        expect(mockLoro.refreshPeerList).toHaveBeenCalled();
    });

    it('should route "awareness" messages to handlePresence', () => {
        const onMessageCb = mockNetworkManager.onMessage.mock.calls[0][0];
        const payload = { id: 'peer1', typing: true };
        
        onMessageCb({ type: 'awareness', payload }, 'peer1', 'adapter1');
        
        expect(mockLoro.refreshPeerList).toHaveBeenCalled();
    });

    it('should broadcast "update" when loro:local-update event is triggered', () => {
        const update = new Uint8Array([5, 6]);
        mockEvents.trigger('loro:local-update', update);
        
        const updateCall = mockNetworkManager.broadcast.mock.calls.find(
            (call: any) => call[0].type === 'update'
        );
        expect(updateCall).toBeDefined();
        expect(updateCall[0].payload).toEqual(update);
    });

    it('should broadcast presence when a peer joins', () => {
        const onPeerJoinCb = mockNetworkManager.onPeerJoin.mock.calls[0][0];
        onPeerJoinCb('new-peer', 'adapter1');

        const presenceCall = mockNetworkManager.broadcast.mock.calls.find(
            (call: any) => call[0].type === 'presence'
        );
        expect(presenceCall).toBeDefined();
        expect(presenceCall[0].payload.id).toBe('local-peer');
    });

    it('should broadcast "cursor" message when only cursor changes', () => {
        // First broadcast establishes baseline
        const subscribeCb = mockLoro.ephemeral.subscribe.mock.calls[0][0];
        mockLoro.ephemeral.get.mockReturnValue({ name: 'Test', color: 'red', cursor: { anchor: 0, head: 0 }, currentFile: 'a.md' });
        subscribeCb(); 
        mockNetworkManager.broadcast.mockClear();

        // Now change only cursor
        mockLoro.ephemeral.get.mockReturnValue({ name: 'Test', color: 'red', cursor: { anchor: 10, head: 10 }, currentFile: 'a.md' });
        subscribeCb();

        const cursorCall = mockNetworkManager.broadcast.mock.calls.find(
            (call: any) => call[0].type === 'cursor'
        );
        expect(cursorCall).toBeDefined();
        expect(cursorCall[0].payload.selection).toEqual({ anchor: 10, head: 10 });
        
        // Ensure full presence was NOT broadcast
        const presenceCall = mockNetworkManager.broadcast.mock.calls.find(
            (call: any) => call[0].type === 'presence'
        );
        expect(presenceCall).toBeUndefined();
    });
});
