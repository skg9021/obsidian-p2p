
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

    beforeEach(() => {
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
            refreshMetadataHash: jest.fn().mockResolvedValue(undefined),
            requestReconcile: jest.fn(),
            isNodeMaterialized: jest.fn().mockReturnValue(true),
        };
        mockNoteBlob = {
            flushAll: jest.fn().mockResolvedValue(undefined),
            buildManifest: jest.fn().mockResolvedValue({}),
            importRemoteUpdate: jest.fn().mockResolvedValue(undefined),
            getNoteMeta: jest.fn().mockResolvedValue({}),
        };
        mockProviderManager = {
            broadcastNotePush: jest.fn(),
            broadcast: jest.fn(),
            broadcastNoteManifest: jest.fn(),
        };
        mockStateTracker = {
            getState: () => 4, // READY
            onStateChange: jest.fn(),
        };
        mockReconciler = {
            forceApply: jest.fn(),
        };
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
    });

    afterEach(() => {
        orchestrator.destroy();
        jest.useRealTimers();
    });

    it('should apply n-push immediately for non-active notes', async () => {
        const batches = [
            { nodeId: 'node1', update: new Uint8Array([1]) },
        ];
        
        // Active file is something else
        mockApp.workspace.getActiveFile.mockReturnValue({ path: 'Other.md' });
        mockLoro.getIDByPath.mockReturnValue('other-node');

        const handler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:push-received')[1];
        
        await handler(batches);

        expect(mockNoteBlob.importRemoteUpdate).toHaveBeenCalledWith('node1', batches[0].update);
        expect(mockLoro.requestReconcile).toHaveBeenCalled();
    });

    it('should buffer n-push for active note while user is typing', async () => {
        const nodeId = 'active-node';
        const batches = [
            { nodeId: nodeId, update: new Uint8Array([1]) },
        ];
        
        // Active file is this note
        mockApp.workspace.getActiveFile.mockReturnValue({ path: 'Active.md' });
        mockLoro.getIDByPath.mockReturnValue(nodeId);

        const pushHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:push-received')[1];
        const localUpdateHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:local-update')[1];

        // 1. User types
        localUpdateHandler(nodeId, new Uint8Array([0]));

        // 2. Remote update arrives
        await pushHandler(batches);

        // Should NOT be applied yet
        expect(mockNoteBlob.importRemoteUpdate).not.toHaveBeenCalled();

        // 3. Wait 300ms (less than 500ms idle)
        jest.advanceTimersByTime(300);
        // Flush microtasks
        await Promise.resolve();
        expect(mockNoteBlob.importRemoteUpdate).not.toHaveBeenCalled();

        // 4. Wait another 300ms (total 600ms idle)
        jest.advanceTimersByTime(300);
        // Flush microtasks
        await Promise.resolve();
        await Promise.resolve();
        
        expect(mockNoteBlob.importRemoteUpdate).toHaveBeenCalledWith(nodeId, batches[0].update);
    });

    it('should force apply buffered updates after 2s even if user is still typing', async () => {
        const nodeId = 'active-node';
        const batches = [
            { nodeId: nodeId, update: new Uint8Array([1]) },
        ];
        
        mockApp.workspace.getActiveFile.mockReturnValue({ path: 'Active.md' });
        mockLoro.getIDByPath.mockReturnValue(nodeId);

        const pushHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:push-received')[1];
        const localUpdateHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:local-update')[1];

        // 0. Initialize lastLocalEdit
        localUpdateHandler(nodeId, new Uint8Array([0]));

        // 1. Remote update arrives
        await pushHandler(batches);
        
        // 2. User keeps typing every 300ms
        for (let i = 1; i <= 6; i++) {
            jest.advanceTimersByTime(300);
            localUpdateHandler(nodeId, new Uint8Array([i]));
            await Promise.resolve();
            expect(mockNoteBlob.importRemoteUpdate).not.toHaveBeenCalled();
        }

        // Total time: 1800ms (+ initial 0ms). Still not applied because idle is reset.
        
        // 3. Advance to 2100ms
        jest.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
        
        // Should be forced applied now (heartbeat > 2000ms)
        expect(mockNoteBlob.importRemoteUpdate).toHaveBeenCalledWith(nodeId, batches[0].update);
    });
});
