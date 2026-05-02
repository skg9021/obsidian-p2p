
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

describe('SyncOrchestrator Healing Loop', () => {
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
        };
        mockNoteBlob = {
            flushAll: jest.fn().mockResolvedValue(undefined),
            buildManifest: jest.fn().mockResolvedValue({}),
        };
        mockProviderManager = {
            broadcast: jest.fn(),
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
    });

    afterEach(() => {
        orchestrator.destroy();
        jest.useRealTimers();
    });

    it('should broadcast manifest every 60 seconds', async () => {
        orchestrator.initialize();
        
        // Wait for initial async broadcastManifest
        await Promise.resolve();
        await Promise.resolve();

        // 1. Initial broadcast on init
        expect(mockNoteBlob.buildManifest).toHaveBeenCalledTimes(1);

        // 2. Advance 59 seconds - no new broadcast
        jest.advanceTimersByTime(59000);
        await Promise.resolve();
        expect(mockNoteBlob.buildManifest).toHaveBeenCalledTimes(1);

        // 3. Advance to 60 seconds - should trigger broadcast
        jest.advanceTimersByTime(1000);
        await Promise.resolve();
        await Promise.resolve();
        expect(mockNoteBlob.buildManifest).toHaveBeenCalledTimes(2);

        // 4. Advance another 60 seconds
        jest.advanceTimersByTime(60000);
        await Promise.resolve();
        await Promise.resolve();
        expect(mockNoteBlob.buildManifest).toHaveBeenCalledTimes(3);
    });
});
