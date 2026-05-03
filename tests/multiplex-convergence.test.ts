
import { SyncOrchestrator } from '../src/core/engine/sync-orchestrator';
import { SyncMessage, INetworkManager, SystemState } from '../src/core/interfaces';
import { Events } from 'obsidian';
import { LoroDoc } from 'loro-crdt';

describe('Multiplexed CRDT Convergence', () => {
    let orchestratorA: SyncOrchestrator;
    let orchestratorB: SyncOrchestrator;
    let mockLoroA: any;
    let mockLoroB: any;
    let mockNetworkManagerA: any;
    let mockNetworkManagerB: any;
    let mockEvents: any;

    beforeEach(() => {
        mockEvents = new Events();
        
        // Mock Loro Service for A
        const ephemeralA = new Map();
        ephemeralA.set('peer-A', { name: 'Peer A' });
        mockLoroA = {
            peerIdStr: 'peer-A',
            importUpdate: jest.fn(),
            importSnapshot: jest.fn(),
            ephemeral: {
                subscribe: jest.fn().mockReturnValue(() => {}),
                get: jest.fn((id) => ephemeralA.get(id)),
                set: jest.fn((id, data) => ephemeralA.set(id, data)),
                getAllStates: jest.fn().mockReturnValue({})
            },
            refreshPeerList: jest.fn()
        };

        // Mock Loro Service for B
        const ephemeralB = new Map();
        ephemeralB.set('peer-B', { name: 'Peer B' });
        mockLoroB = {
            peerIdStr: 'peer-B',
            importUpdate: jest.fn(),
            importSnapshot: jest.fn(),
            ephemeral: {
                subscribe: jest.fn().mockReturnValue(() => {}),
                get: jest.fn((id) => ephemeralB.get(id)),
                set: jest.fn((id, data) => ephemeralB.set(id, data)),
                getAllStates: jest.fn().mockReturnValue({})
            },
            refreshPeerList: jest.fn()
        };

        mockNetworkManagerA = {
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn()
        };

        mockNetworkManagerB = {
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn()
        };

        const mockStateTracker = {
            getState: jest.fn().mockReturnValue(SystemState.READY),
            onStateChange: jest.fn()
        };

        const mockCommon = {
            app: { workspace: { getActiveFile: jest.fn() } },
            noteBlob: { 
                getDoc: jest.fn(), 
                importRemoteUpdate: jest.fn(), 
                getNoteMeta: jest.fn(),
                flushAll: jest.fn().mockResolvedValue(undefined),
                buildManifest: jest.fn().mockResolvedValue({})
            },
            reconciler: { isStable: true, onStabilityChange: jest.fn(), forceApply: jest.fn() },
            conflictResolver: { resolveSemanticConflicts: jest.fn() },
            state: {},
            treeIndex: {}
        };

        orchestratorA = new SyncOrchestrator(
            mockCommon.app as any,
            mockEvents,
            mockLoroA,
            mockCommon.noteBlob as any,
            mockNetworkManagerA,
            mockStateTracker as any,
            mockCommon.reconciler as any,
            mockCommon.conflictResolver as any,
            mockCommon.state as any,
            mockCommon.treeIndex as any
        );

        orchestratorB = new SyncOrchestrator(
            mockCommon.app as any,
            mockEvents,
            mockLoroB,
            mockCommon.noteBlob as any,
            mockNetworkManagerB,
            mockStateTracker as any,
            mockCommon.reconciler as any,
            mockCommon.conflictResolver as any,
            mockCommon.state as any,
            mockCommon.treeIndex as any
        );

        orchestratorA.initialize();
        orchestratorB.initialize();

        // Bridge the two network managers
        const onMessageA = mockNetworkManagerA.onMessage.mock.calls[0][0];
        const onMessageB = mockNetworkManagerB.onMessage.mock.calls[0][0];

        mockNetworkManagerA.broadcast.mockImplementation((msg: SyncMessage) => onMessageB(msg, 'peer-A', 'adapter1'));
        mockNetworkManagerB.broadcast.mockImplementation((msg: SyncMessage) => onMessageA(msg, 'peer-B', 'adapter1'));
    });

    afterEach(() => {
        orchestratorA.destroy();
        orchestratorB.destroy();
    });

    it('should converge Loro updates across multiplexed channel', () => {
        const updatePayload = new Uint8Array([1, 2, 3]);
        
        // Peer A broadcasts a local update
        mockEvents.trigger('loro:local-update', updatePayload);
        
        // Peer B should have received it and called importUpdate
        expect(mockLoroB.importUpdate).toHaveBeenCalledWith(updatePayload);
    });

    it('should converge presence and cursor across multiplexed channel', () => {
        // Peer A presence update
        const subscribeCbA = mockLoroA.ephemeral.subscribe.mock.calls[0][0];
        // Change name to force full presence broadcast (otherwise it might just send 'cursor' delta)
        const presenceA = { id: 'peer-A', name: 'Peer A Updated', cursor: { anchor: 5, head: 5 } };
        mockLoroA.ephemeral.get.mockReturnValue(presenceA);
        
        subscribeCbA(); // Trigger broadcast from A

        // Peer B should have received it and updated its ephemeral store
        expect(mockLoroB.ephemeral.set).toHaveBeenCalledWith('peer-A', expect.objectContaining({
            name: 'Peer A Updated',
            cursor: { anchor: 5, head: 5 }
        }));
    });

    it('should use optimized "cursor" type for partial updates', () => {
        const subscribeCbA = mockLoroA.ephemeral.subscribe.mock.calls[0][0];
        
        // Initial presence broadcast
        const presenceA1 = { id: 'peer-A', name: 'Peer A', color: 'blue', cursor: { anchor: 0, head: 0 }, currentFile: 'doc.md' };
        mockLoroA.ephemeral.get.mockReturnValue(presenceA1);
        subscribeCbA();
        mockNetworkManagerA.broadcast.mockClear();

        // Cursor only change
        const presenceA2 = { id: 'peer-A', name: 'Peer A', color: 'blue', cursor: { anchor: 10, head: 10 }, currentFile: 'doc.md' };
        mockLoroA.ephemeral.get.mockReturnValue(presenceA2);
        subscribeCbA();

        // Verify "cursor" type was broadcasted
        const broadcastCall = mockNetworkManagerA.broadcast.mock.calls[0][0];
        expect(broadcastCall.type).toBe('cursor');
        expect(broadcastCall.payload.selection).toEqual({ anchor: 10, head: 10 });
    });
});
