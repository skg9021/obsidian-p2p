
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

describe('SyncOrchestrator Ghost Buffer', () => {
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
            isNodeMaterialized: jest.fn(),
        };
        mockNoteBlob = {
            flushAll: jest.fn().mockResolvedValue(undefined),
            buildManifest: jest.fn().mockResolvedValue({}),
            importRemoteUpdate: jest.fn().mockResolvedValue(undefined),
            getNoteMeta: jest.fn(),
            getDoc: jest.fn().mockResolvedValue({
                version: () => ({ encode: () => new Uint8Array() }),
            }),
        };
        mockProviderManager = {
            broadcastNotePush: jest.fn(),
            broadcast: jest.fn(),
            broadcastNoteManifest: jest.fn(),
            sendNoteVVReq: jest.fn(),
            sendNoteRequest: jest.fn(),
        };
        mockStateTracker = {
            getState: () => 4, // READY
            onStateChange: jest.fn(),
        };
        mockReconciler = {
            forceApply: jest.fn(),
            isStable: true,
            onStabilityChange: jest.fn((cb) => cb()),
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

    it('should buffer n-push for unknown nodeId in ghost buffer', async () => {
        const nodeId = 'ghost-node';
        const batches = [
            { nodeId: nodeId, update: new Uint8Array([1]) },
        ];
        
        // Mock isNodeMaterialized to return false (unknown node)
        mockLoro.isNodeMaterialized.mockReturnValue(false);

        const pushHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:push-received')[1];
        
        await pushHandler(batches);

        // Should NOT be applied yet
        expect(mockNoteBlob.importRemoteUpdate).not.toHaveBeenCalled();
    });

    it('should apply ghost updates when manifest for that nodeId arrives', async () => {
        const nodeId = 'ghost-node';
        const batches = [
            { nodeId: nodeId, update: new Uint8Array([1]) },
        ];
        
        mockLoro.isNodeMaterialized.mockReturnValueOnce(false); // Unknown during push

        const pushHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:push-received')[1];
        const manifestHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:manifest-received')[1];
        
        await pushHandler(batches);
        
        // Now manifest arrives
        mockLoro.isNodeMaterialized.mockReturnValue(true); // Now known
        const manifest = {
            [nodeId]: { hash: 'remote', frontiers: new Uint8Array() }
        };

        await manifestHandler(manifest, 'peer1');

        // Should be applied from ghost buffer
        expect(mockNoteBlob.importRemoteUpdate).toHaveBeenCalledWith(nodeId, batches[0].update);
    });

    it('should prune ghost items after 5 seconds', async () => {
        const nodeId = 'ghost-node';
        const batches = [
            { nodeId: nodeId, update: new Uint8Array([1]) },
        ];
        
        mockLoro.isNodeMaterialized.mockReturnValue(false);

        const pushHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:push-received')[1];
        const manifestHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:manifest-received')[1];
        
        // Use setSystemTime for precise control
        const startTime = 1000000;
        jest.setSystemTime(startTime);
        
        await pushHandler(batches);
        
        // Advance time 6 seconds
        jest.setSystemTime(startTime + 6000);
        jest.advanceTimersByTime(6000);
        
        // Process while STILL not materialized -> should prune
        mockLoro.isNodeMaterialized.mockReturnValue(false);
        orchestrator['processGhostBuffer']();
        
        // Even if it materializes now, updates should be gone
        mockLoro.isNodeMaterialized.mockReturnValue(true);
        orchestrator['processGhostBuffer']();
        
        // Should NOT be applied because it was pruned
        expect(mockNoteBlob.importRemoteUpdate).not.toHaveBeenCalled();
    });
});
