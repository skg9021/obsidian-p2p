import { LoroDoc, encodeFrontiers, decodeFrontiers, VersionVector } from 'loro-crdt';
import { SyncOrchestrator } from '../src/core/engine/sync-orchestrator';

// Mock obsidian
jest.mock('obsidian', () => ({
    App: class { 
        workspace = { 
            getActiveFile: () => null,
            on: jest.fn(),
            offref: jest.fn()
        }; 
    },
    Events: class { 
        private handlers: Map<string, Function[]> = new Map();
        async trigger(event: string, ...args: any[]) {
            const handlers = this.handlers.get(event) || [];
            for (const fn of handlers) {
                await fn(...args);
            }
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
    debounce: (fn: any) => {
        const f = fn as any;
        f.cancel = jest.fn();
        return f;
    },
}));

describe('Regression Reproduction: Offline Edits Overwritten', () => {
    let orchestratorA: SyncOrchestrator;
    let orchestratorB: SyncOrchestrator;
    
    let mockNoteBlobA: any;
    let mockNoteBlobB: any;
    
    let mockProviderManagerA: any;
    let mockProviderManagerB: any;
    
    let mockEventsA: any;
    let mockEventsB: any;
    
    const nodeId = 'test-node-id';

    beforeEach(async () => {
        jest.clearAllMocks();

        mockEventsA = new (require('obsidian').Events)();
        mockEventsB = new (require('obsidian').Events)();

        // Setup mock NoteBlobs that hold actual LoroDocs
        const docA = new LoroDoc();
        docA.setPeerId(1n);
        const docB = new LoroDoc();
        docB.setPeerId(2n);

        mockNoteBlobA = {
            getDoc: jest.fn().mockResolvedValue(docA),
            getNoteMeta: jest.fn(),
            buildManifest: jest.fn().mockResolvedValue({}),
            importRemoteUpdate: jest.fn().mockImplementation(async (id, update) => {
                docA.import(update);
                docA.commit();
            }),
            flushAll: jest.fn(),
        };

        mockNoteBlobB = {
            getDoc: jest.fn().mockResolvedValue(docB),
            getNoteMeta: jest.fn(),
            buildManifest: jest.fn().mockResolvedValue({}),
            importRemoteUpdate: jest.fn().mockImplementation(async (id, update) => {
                docB.import(update);
                docB.commit();
            }),
            flushAll: jest.fn(),
        };

        // Mock ProviderManagers to route events between A and B
        mockProviderManagerA = {
            sendNoteVVReq: jest.fn().mockImplementation(async (id, vv, peer) => {
                await mockEventsB.trigger('note:vv-req-received', id, vv, 'peer-A');
            }),
            sendNoteVVRes: jest.fn().mockImplementation(async (id, update, peer) => {
                await mockEventsB.trigger('note:vv-res-received', id, update, 'peer-A');
            }),
            sendNoteRequest: jest.fn().mockImplementation(async (id, peer) => {
                await mockEventsB.trigger('note:snapshot-requested', id, 'peer-A');
            }),
            sendNoteSnapshot: jest.fn().mockImplementation(async (id, snapshot, peer) => {
                await mockEventsB.trigger('note:remote-update', id, snapshot);
            }),
            broadcastNoteManifest: jest.fn().mockImplementation(async (manifest) => {
                await mockEventsB.trigger('note:manifest-received', manifest, 'peer-A');
            }),
        };

        mockProviderManagerB = {
            sendNoteVVReq: jest.fn().mockImplementation(async (id, vv, peer) => {
                await mockEventsA.trigger('note:vv-req-received', id, vv, 'peer-B');
            }),
            sendNoteVVRes: jest.fn().mockImplementation(async (id, update, peer) => {
                await mockEventsA.trigger('note:vv-res-received', id, update, 'peer-B');
            }),
            sendNoteRequest: jest.fn().mockImplementation(async (id, peer) => {
                await mockEventsA.trigger('note:snapshot-requested', id, 'peer-B');
            }),
            sendNoteSnapshot: jest.fn().mockImplementation(async (id, snapshot, peer) => {
                await mockEventsA.trigger('note:remote-update', id, snapshot);
            }),
            broadcastNoteManifest: jest.fn().mockImplementation(async (manifest) => {
                await mockEventsA.trigger('note:manifest-received', manifest, 'peer-B');
            }),
        };

        const mockStateTracker = { getState: () => 4, onStateChange: jest.fn() };
        const mockReconciler = { isStable: true, onStabilityChange: jest.fn(), forceApply: jest.fn() };
        const mockLoro = { refreshMetadataHash: jest.fn(), requestReconcile: jest.fn() };

        const mockTreeIndex = { getIDByPath: jest.fn() };

        orchestratorA = new SyncOrchestrator(
            { workspace: { on: jest.fn(), getActiveFile: () => null } } as any,
            mockEventsA,
            mockLoro as any,
            mockNoteBlobA as any,
            mockProviderManagerA as any,
            mockStateTracker as any,
            mockReconciler as any,
            {} as any,
            { trackHash: jest.fn() } as any,
            mockTreeIndex as any
        );

        orchestratorB = new SyncOrchestrator(
            { workspace: { on: jest.fn(), getActiveFile: () => null } } as any,
            mockEventsB,
            mockLoro as any,
            mockNoteBlobB as any,
            mockProviderManagerB as any,
            mockStateTracker as any,
            mockReconciler as any,
            {} as any,
            { trackHash: jest.fn() } as any,
            mockTreeIndex as any
        );

        orchestratorA.initialize();
        orchestratorB.initialize();
    });

    it('should NOT overwrite offline edits when reconnecting', async () => {
        const docA = await mockNoteBlobA.getDoc(nodeId);
        const docB = await mockNoteBlobB.getDoc(nodeId);

        // 1. Initial shared state
        docA.getText('text').insert(0, 'Initial');
        docA.commit();
        docB.import(docA.export({ mode: 'snapshot' }));
        docB.commit();

        expect(docA.getText('text').toString()).toBe('Initial');
        expect(docB.getText('text').toString()).toBe('Initial');

        // 2. Offline edits
        docA.getText('text').insert(7, ' - Peer A');
        docA.commit();
        
        docB.getText('text').insert(7, ' - Peer B');
        docB.commit();

        expect(docA.getText('text').toString()).toBe('Initial - Peer A');
        expect(docB.getText('text').toString()).toBe('Initial - Peer B');

        // 3. Reconnect (Simulate manifest exchange)
        const getMeta = async (doc: LoroDoc) => ({
            hash: 'some-hash-' + Math.random(), // In reality this is content-based
            frontiers: encodeFrontiers(doc.frontiers())
        });

        const metaA = await getMeta(docA);
        const metaB = await getMeta(docB);

        mockNoteBlobA.getNoteMeta.mockResolvedValue(metaA);
        mockNoteBlobB.getNoteMeta.mockResolvedValue(metaB);

        // Peer A sends manifest to B
        await mockProviderManagerA.broadcastNoteManifest({ [nodeId]: metaA });

        // Peer B should have received it, detected divergence, and requested VV delta
        // Then Peer A should have received VV request and sent VV response
        // Then Peer B should have received VV response and merged

        // Now Peer B sends manifest to A
        await mockProviderManagerB.broadcastNoteManifest({ [nodeId]: metaB });

        // Verify merge on both sides
        const finalA = docA.getText('text').toString();
        const finalB = docB.getText('text').toString();

        console.log('Final Text A:', finalA);
        console.log('Final Text B:', finalB);

        // Deterministic merge: "Initial - Peer B - Peer A" or similar
        expect(finalA).toContain('Peer A');
        expect(finalA).toContain('Peer B');
        expect(finalB).toContain('Peer A');
        expect(finalB).toContain('Peer B');
        expect(finalA).toBe(finalB);
    });
});
