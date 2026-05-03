
import { SyncOrchestrator } from '../src/core/engine/sync-orchestrator';
import { Events, App } from 'obsidian';

jest.mock('obsidian', () => ({
    Events: class {
        trigger = jest.fn();
        on = jest.fn();
        off = jest.fn();
    },
    debounce: (fn: any) => fn,
}));

describe('SyncOrchestrator Note Pulse', () => {
    let orchestrator: SyncOrchestrator;
    let mockApp: any;
    let mockEvents: Events;
    let mockLoro: any;
    let mockNoteBlob: any;
    let mockProviderManager: any;
    let mockStateTracker: any;
    let mockReconciler: any;
    let mockConflictResolver: any;
    let mockState: any;

    beforeEach(async () => {
        jest.useFakeTimers();
        mockApp = {
            workspace: {
                on: jest.fn(),
                offref: jest.fn(),
                getActiveFile: jest.fn(),
            },
        };
        mockEvents = new Events();
        mockLoro = {
            getIDByPath: jest.fn(),
        };
        mockNoteBlob = {
            flushAll: jest.fn().mockResolvedValue(undefined),
            buildManifest: jest.fn().mockResolvedValue({}),
        };
        mockProviderManager = {
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
        };
        mockStateTracker = {
            getState: () => 4, // READY
            onStateChange: jest.fn(),
        };
        mockReconciler = { isStable: true };
        mockConflictResolver = {};
        mockState = {};

        orchestrator = new SyncOrchestrator(
            mockApp as any,
            mockEvents,
            mockLoro as any,
            mockNoteBlob as any,
            mockProviderManager as any,
            mockStateTracker as any,
            mockReconciler as any,
            mockConflictResolver as any,
            mockState,
            {} as any // treeIndex
        );
        orchestrator.initialize();
        
        // Let async broadcastManifest start
        await Promise.resolve();
        // Advance timers to let it finish (GreedyBatcher window)
        jest.advanceTimersByTime(100);
        await Promise.resolve();
        
        mockProviderManager.broadcast.mockClear();
    });

    afterEach(() => {
        orchestrator.destroy();
        jest.useRealTimers();
    });

    it('should batch multiple local note updates and broadcast them', async () => {
        const nodeId1 = 'node1';
        const update1 = new Uint8Array([1]);
        const nodeId2 = 'node2';
        const update2 = new Uint8Array([2]);

        // Find the handler for 'note:local-update'
        const handler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:local-update')[1];
        
        // 1. First update - should be emitted immediately by GreedyBatcher
        handler(nodeId1, update1);
        expect(mockProviderManager.broadcast).toHaveBeenCalledWith({
            type: 'n-push',
            payload: { batches: [{ nodeId: nodeId1, update: update1 }] }
        });

        // 2. Second update - should be batched
        handler(nodeId2, update2);
        expect(mockProviderManager.broadcast).toHaveBeenCalledTimes(1);

        // 3. Advance timers to flush the batch
        jest.advanceTimersByTime(300);
        expect(mockProviderManager.broadcast).toHaveBeenCalledTimes(2);
        expect(mockProviderManager.broadcast).toHaveBeenLastCalledWith({
            type: 'n-push',
            payload: { batches: [{ nodeId: nodeId2, update: update2 }] }
        });
    });
});
