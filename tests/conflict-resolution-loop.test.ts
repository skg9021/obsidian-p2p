import { SyncOrchestrator } from '../src/core/engine/sync-orchestrator';

// Mock obsidian
jest.mock('obsidian', () => ({
    App: class {
        workspace = {
            getActiveFile: () => null,
            on: jest.fn()
        };
    },
    Events: class {
        private handlers: Map<string, Function[]> = new Map();
        trigger(event: string, ...args: any[]) {
            this.handlers.get(event)?.forEach(fn => fn(...args));
        }
        on(event: string, fn: Function) {
            if (!this.handlers.has(event)) this.handlers.set(event, []);
            this.handlers.get(event)!.push(fn);
        }
        off(event: string, fn: Function) {
            const list = this.handlers.get(event);
            if (list) {
                const idx = list.indexOf(fn);
                if (idx !== -1) list.splice(idx, 1);
            }
        }
    },
    debounce: (fn: any) => fn,
}));

describe('Conflict Resolution Loop Prevention (Issue #19)', () => {
    let orchestrator: SyncOrchestrator;
    let mockLoro: any;
    let mockNoteBlob: any;
    let mockNetworkManager: any;
    let mockEvents: any;
    let mockReconciler: any;
    let mockStateTracker: any;
    let mockState: any;
    let mockConflictResolver: any;

    beforeEach(() => {
        jest.clearAllMocks();

        mockEvents = new (require('obsidian').Events)();

        mockLoro = {
            peerIdStr: 'peer-A',
            refreshMetadataHash: jest.fn().mockResolvedValue(undefined),
            requestReconcile: jest.fn(),
            isNodeMaterialized: jest.fn().mockReturnValue(false),
            getIDByPath: jest.fn(),
            ephemeral: null,
            doc: {
                subscribe: jest.fn().mockReturnValue(() => {})
            }
        };

        mockNoteBlob = {
            getDoc: jest.fn(),
            getNoteMeta: jest.fn(),
            buildManifest: jest.fn().mockResolvedValue({}),
            flushAll: jest.fn().mockResolvedValue(undefined),
            importRemoteUpdate: jest.fn().mockResolvedValue(undefined),
            replaceDoc: jest.fn().mockResolvedValue(undefined),
        };

        mockNetworkManager = {
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            getAdapters: jest.fn().mockReturnValue([]),
        };

        mockReconciler = {
            isStable: true,
            onStabilityChange: jest.fn(),
            forceApply: jest.fn(),
        };

        mockStateTracker = {
            getState: jest.fn().mockReturnValue(4), // SystemState.READY
            onStateChange: jest.fn(),
        };

        mockState = {
            trackHash: jest.fn(),
            getIdByPath: jest.fn(),
        };

        // KEY: Initially, mock it returning void to show compilation/type error or test failure
        mockConflictResolver = {
            resolveSemanticConflicts: jest.fn().mockResolvedValue(undefined),
        };

        orchestrator = new SyncOrchestrator(
            { workspace: { on: jest.fn(), getActiveFile: () => null } } as any,
            mockEvents,
            mockLoro as any,
            mockNoteBlob as any,
            mockNetworkManager as any,
            mockStateTracker as any,
            mockReconciler as any,
            mockConflictResolver as any,
            mockState as any,
            {} as any,
        );

        orchestrator.initialize();
    });

    afterEach(() => {
        orchestrator.destroy();
    });

    it('should NOT call requestReconcile when no conflicts are found (breaks the loop)', async () => {
        // Arrange: conflict resolver returns false (no mutations)
        // Note: Currently returns undefined, which we want to change to false
        mockConflictResolver.resolveSemanticConflicts.mockResolvedValue(false);

        jest.useFakeTimers();

        // Act: trigger the deferred conflict resolution
        (orchestrator as any).scheduleConflictResolution();

        // Advance past the 5s timer
        jest.advanceTimersByTime(5000);

        // Flush the async callback
        await Promise.resolve();
        await Promise.resolve();

        // Assert: requestReconcile was NOT called because no conflicts were found
        expect(mockConflictResolver.resolveSemanticConflicts).toHaveBeenCalled();
        expect(mockLoro.requestReconcile).not.toHaveBeenCalled();

        jest.useRealTimers();
    });
});
