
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

describe('SyncOrchestrator Active Note Smoothness', () => {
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
    let networkCallback: any;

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
            isNodeMaterialized: jest.fn().mockReturnValue(true),
            requestReconcile: jest.fn(),
        };
        mockNoteBlob = {
            flushAll: jest.fn().mockResolvedValue(undefined),
            buildManifest: jest.fn().mockResolvedValue({}),
            importRemoteUpdate: jest.fn().mockResolvedValue(undefined),
        };
        mockProviderManager = {
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(cb => networkCallback = cb),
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
        
        await Promise.resolve();
        mockProviderManager.broadcast.mockClear();
    });

    afterEach(() => {
        orchestrator.destroy();
        jest.useRealTimers();
    });

    it('should apply n-push immediately for non-active notes', async () => {
        const nodeId = 'node1';
        const batches = [{ nodeId, update: new Uint8Array([1]) }];
        
        // Mock current file to be different
        mockApp.workspace.getActiveFile.mockReturnValue({ path: 'other.md' });
        mockLoro.getIDByPath.mockReturnValue('other-node');

        networkCallback({ type: 'n-push', payload: { batches } }, 'peer1');
        await Promise.resolve();

        expect(mockNoteBlob.importRemoteUpdate).toHaveBeenCalledWith('node1', batches[0].update);
        expect(mockLoro.requestReconcile).toHaveBeenCalled();
    });

    it('should buffer n-push for active note while user is typing', async () => {
        const nodeId = 'active-node';
        const batches = [{ nodeId, update: new Uint8Array([1]) }];
        
        // Mock current file
        mockApp.workspace.getActiveFile.mockReturnValue({ path: 'active.md' });
        mockLoro.getIDByPath.mockReturnValue(nodeId);

        // 1. User is typing (local update happens)
        const localUpdateHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:local-update')[1];
        localUpdateHandler(nodeId, new Uint8Array([0]));

        // 2. Remote update arrives
        networkCallback({ type: 'n-push', payload: { batches } }, 'peer1');
        await Promise.resolve();

        // Should NOT be applied yet
        expect(mockNoteBlob.importRemoteUpdate).not.toHaveBeenCalled();

        // 3. Wait for idle (500ms)
        jest.advanceTimersByTime(600);
        await Promise.resolve();
        
        expect(mockNoteBlob.importRemoteUpdate).toHaveBeenCalledWith(nodeId, batches[0].update);
    });

    it('should force apply buffered updates after 2s even if user is still typing', async () => {
        const nodeId = 'active-node';
        const batches = [{ nodeId, update: new Uint8Array([1]) }];
        
        mockApp.workspace.getActiveFile.mockReturnValue({ path: 'active.md' });
        mockLoro.getIDByPath.mockReturnValue(nodeId);

        // Remote update arrives
        networkCallback({ type: 'n-push', payload: { batches } }, 'peer1');
        await Promise.resolve();

        // User keeps typing every 300ms
        for (let i = 0; i < 7; i++) {
            const localUpdateHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:local-update')[1];
            localUpdateHandler(nodeId, new Uint8Array([i]));
            jest.advanceTimersByTime(300);
            await Promise.resolve();
        }
        
        // Should be forced applied now (heartbeat > 2000ms)
        expect(mockNoteBlob.importRemoteUpdate).toHaveBeenCalledWith(nodeId, batches[0].update);
    });
});
