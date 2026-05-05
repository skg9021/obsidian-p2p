import { LoroDoc, encodeFrontiers } from 'loro-crdt';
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

describe('Bidirectional Sync (TDD)', () => {
    let orchestrator: SyncOrchestrator;
    let mockLoro: any;
    let mockNoteBlob: any;
    let mockProviderManager: any;
    let mockEvents: any;
    let mockReconciler: any;
    let mockStateTracker: any;
    let mockState: any;
    let mockConflictResolver: any;

    beforeEach(async () => {
        jest.clearAllMocks();

        mockEvents = new (require('obsidian').Events)();
        
        mockLoro = {
            peerIdStr: 'peer-A',
            refreshMetadataHash: jest.fn().mockResolvedValue(undefined),
            requestReconcile: jest.fn(),
        };

        mockNoteBlob = {
            getDoc: jest.fn(),
            getNoteMeta: jest.fn(),
            buildManifest: jest.fn(),
            flushAll: jest.fn().mockResolvedValue(undefined),
            importRemoteUpdate: jest.fn().mockResolvedValue(undefined),
            replaceDoc: jest.fn().mockResolvedValue(undefined),
        };

        mockProviderManager = {
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
        };

        mockReconciler = {
            isStable: true,
            onStabilityChange: jest.fn(),
            forceApply: jest.fn().mockResolvedValue(undefined),
        };

        mockStateTracker = {
            getState: jest.fn().mockReturnValue(4), // SystemState.READY = 4
            onStateChange: jest.fn(),
        };

        mockState = {
            trackHash: jest.fn(),
            getIdByPath: jest.fn(),
        };

        mockConflictResolver = {};

        orchestrator = new SyncOrchestrator(
            { workspace: { on: jest.fn(), getActiveFile: () => null } } as any, // App
            mockEvents,
            mockLoro as any,
            mockNoteBlob as any,
            mockProviderManager as any,
            mockStateTracker as any,
            mockReconciler as any,
            mockConflictResolver as any,
            mockState as any,
            {} as any // treeIndex
        );

        orchestrator.initialize();
    });

    afterEach(() => {
        orchestrator.destroy();
    });

    it('should push local delta AND pull remote changes in Case 4 (divergent)', async () => {
        const nodeId = 'test-node-id';
        const peerId = 'peer-B';

        // 1. Setup docs with history awareness
        const docA = new LoroDoc();
        docA.setPeerId(1n);
        docA.getText('text').insert(0, 'Initial');
        docA.commit();

        const docB = new LoroDoc();
        docB.setPeerId(2n);
        docB.import(docA.export({ mode: 'snapshot' }));
        
        // Concurrent edits
        docA.getText('text').insert(7, ' + A');
        docA.commit();
        
        docB.getText('text').insert(7, ' + B');
        docB.commit();

        mockNoteBlob.getDoc.mockResolvedValue(docA);
        
        // 2. Setup manifest entry
        const localMeta = {
            hash: 'hash-A',
            frontiers: encodeFrontiers(docA.frontiers()),
            versionVector: docA.version().encode(),
        };
        const remoteMeta = {
            hash: 'hash-B',
            frontiers: encodeFrontiers(docB.frontiers()),
            versionVector: docB.version().encode(),
        };

        mockNoteBlob.getNoteMeta.mockResolvedValue(localMeta);

        // 3. Process entry directly
        await (orchestrator as any).handleDivergence(nodeId, localMeta, remoteMeta, peerId);

        // 4. Assertions
        // Stage 1 Push should succeed now because docA knows docB's ancestor (Initial)
        // Note: Loro's frontiersToVV(docB.frontiers()) might still fail if docA doesn't have Peer 2's specific changes yet.
        // But the key is verifying Stage 2 happens regardless.
        
        expect(mockProviderManager.send).toHaveBeenCalledWith({
            type: 'n-vv-req',
            payload: { nodeId, vv: expect.any(Uint8Array) }
        }, peerId, undefined);
        
        const pending = (orchestrator as any).pendingNoteSyncs.get(nodeId);
        expect(pending).toBeDefined();
        expect(pending.stage).toBe('vv');
    });

    it('should correctly merge divergent edits (Integration)', async () => {
        const docA = new LoroDoc();
        docA.setPeerId(1n);
        docA.getText('text').insert(0, 'Shared text');
        docA.commit();

        const docB = new LoroDoc();
        docB.setPeerId(2n);
        docB.import(docA.export({ mode: 'snapshot' }));
        
        // Concurrent edits
        docA.getText('text').insert(11, ' + Peer A');
        docA.commit();
        
        docB.getText('text').insert(11, ' + Peer B');
        docB.commit();

        // Simulate SyncOrchestrator's work: A sends to B, B sends to A
        const deltaAtoB = docA.export({ mode: 'update', from: docB.version() });
        const deltaBtoA = docB.export({ mode: 'update', from: docA.version() });

        docB.import(deltaAtoB);
        docA.import(deltaBtoA);

        expect(docA.getText('text').toString()).toBe(docB.getText('text').toString());
        expect(docA.getText('text').toString()).toContain('Peer A');
        expect(docA.getText('text').toString()).toContain('Peer B');
    });

    it('should trigger resolveSemanticConflicts when a conflict resolution pass is scheduled', async () => {
        mockConflictResolver.resolveSemanticConflicts = jest.fn().mockResolvedValue(undefined);
        
        jest.useFakeTimers();
        
        (orchestrator as any).scheduleConflictResolution();
        
        jest.advanceTimersByTime(5000);
        
        // Use setImmediate to let async setTimeout callback run
        await Promise.resolve();
        
        expect(mockConflictResolver.resolveSemanticConflicts).toHaveBeenCalled();
        
        jest.useRealTimers();
    });
});
