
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
        };
        mockConflictResolver = {};
        mockState = {};

        orchestrator = new SyncOrchestrator(
            mockApp as any,
            mockEvents,
            mockLoro,
            mockNoteBlob,
            mockProviderManager,
            mockStateTracker,
            mockReconciler,
            mockConflictResolver,
            mockState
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
        
        // Mock getNoteMeta to return undefined (unknown node)
        mockNoteBlob.getNoteMeta.mockResolvedValue(undefined);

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
        
        mockNoteBlob.getNoteMeta.mockResolvedValueOnce(undefined); // Unknown during push

        const pushHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:push-received')[1];
        const manifestHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:manifest-received')[1];
        
        await pushHandler(batches);
        
        // Now manifest arrives
        mockNoteBlob.getNoteMeta.mockResolvedValue({ hash: 'local' }); // Now known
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
        
        mockNoteBlob.getNoteMeta.mockResolvedValue(undefined);

        const pushHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:push-received')[1];
        const manifestHandler = (mockEvents.on as jest.Mock).mock.calls.find(call => call[0] === 'note:manifest-received')[1];
        
        // Use setSystemTime for precise control
        const startTime = 1000000;
        jest.setSystemTime(startTime);
        
        await pushHandler(batches);
        
        // Advance 6 seconds
        jest.setSystemTime(startTime + 6000);
        jest.advanceTimersByTime(6000);

        // Now manifest arrives
        mockNoteBlob.getNoteMeta.mockResolvedValue({ hash: 'local' });
        const manifest = {
            [nodeId]: { hash: 'remote', frontiers: new Uint8Array() }
        };

        await manifestHandler(manifest, 'peer1');

        // Should NOT be applied because it was pruned
        expect(mockNoteBlob.importRemoteUpdate).not.toHaveBeenCalledWith(nodeId, batches[0].update);
    });
});
