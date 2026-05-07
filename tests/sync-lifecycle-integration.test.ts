import { createTestLoroService } from './__helpers__/create-loro-service';
import { SyncOrchestrator } from '../src/core/engine/sync-orchestrator';
import { NetworkManager } from '../src/core/engine/network-manager.service';
import { SystemState } from '../src/core/interfaces';
import { App } from 'obsidian';

describe('Sync Lifecycle Integration', () => {
    let context: any;
    let syncOrchestrator: SyncOrchestrator;
    let networkManager: NetworkManager;
    let mockAdapter: any;

    beforeEach(async () => {
        const mockApp = {
            vault: {
                adapter: { exists: jest.fn().mockResolvedValue(true) },
                getAbstractFileByPath: jest.fn()
            },
            workspace: { getActiveFile: jest.fn() }
        };

        context = await createTestLoroService({});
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

        // Mock state tracker
        const mockStateTracker = {
            getState: jest.fn().mockReturnValue(SystemState.READY),
            onStateChange: jest.fn(),
            waitUntilReady: jest.fn().mockResolvedValue(true)
        };

        // @ts-ignore
        syncOrchestrator = new SyncOrchestrator(
            mockApp as unknown as App,
            context.events,
            context.loroService,
            context.noteBlob,
            networkManager,
            mockStateTracker as any,
            context.reconciler,
            context.conflict,
            context.reconciliationState,
            context.treeIndex
        );
        syncOrchestrator.initialize();
    });

    afterEach(async () => {
        await syncOrchestrator.destroy();
        networkManager.destroy();
        if (context && context.loroService) await context.loroService.destroy();
    });

    it('should trigger manifest broadcast when loro:sync-session-complete is emitted', async () => {
        const broadcastSpy = jest.spyOn(mockAdapter, 'broadcast');
        
        // Directly trigger the event on the bus
        context.events.trigger('loro:sync-session-complete');
        
        // Wait for async event handling (broadcastManifest is async)
        await new Promise(resolve => setTimeout(resolve, 100));
        
        expect(broadcastSpy).toHaveBeenCalled();
        const call = broadcastSpy.mock.calls.find(c => (c[0] as any).type === 'n-manifest');
        expect(call).toBeDefined();
    });

    it('should trigger sync complete event after LoroService reconciliation', async () => {
        const eventSpy = jest.fn();
        context.events.on('loro:sync-session-complete', eventSpy);

        // Mock doReconcile to resolve immediately
        jest.spyOn(context.loroService as any, 'doReconcile').mockResolvedValue(undefined);

        // Trigger reconciliation
        context.loroService.requestReconcile();

        // Wait for reconciliation to finish (it's async)
        await context.loroService.pendingReconcile;
        
        // The finally block runs after pendingReconcile resolves
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(eventSpy).toHaveBeenCalled();
    });
});
