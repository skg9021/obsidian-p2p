import { createTestLoroService } from './__helpers__/create-loro-service';
import { SyncOrchestrator } from '../src/core/engine/sync-orchestrator';
import { SystemState } from '../src/core/interfaces';
import { FileTransferService } from '../src/core/engine/file-transfer.service';
import { logger } from '../src/utils/logger';
import { encode, decode } from '@msgpack/msgpack';

logger.level = 'debug';

describe('Binary Sync Reproduction', () => {
    jest.setTimeout(40000);
    let peerA: any;
    let peerB: any;
    let orchestratorA: SyncOrchestrator;
    let orchestratorB: SyncOrchestrator;
    let transferA: FileTransferService;
    let transferB: FileTransferService;
    let handlerA: any;
    let handlerB: any;
    let rpcHandlersA: Map<string, any> = new Map();

    beforeEach(async () => {
        jest.clearAllMocks();

        // Setup Peer A
        peerA = await createTestLoroService({ peerId: 'peerA' });
        
        // Setup Peer B
        peerB = await createTestLoroService({ peerId: 'peerB' });

        // Wire regular messages
        peerA.network.broadcast.mockImplementation((msg: any) => {
            const handler = peerB.network.onMessage.mock.calls[0]?.[0];
            if (handler) setImmediate(() => handler(msg, 'peerA', 'local'));
        });
        peerA.network.send.mockImplementation((msg: any, target: string) => {
            const handler = peerB.network.onMessage.mock.calls[0]?.[0];
            if (handler) setImmediate(() => handler(msg, 'peerA', 'local'));
        });

        peerB.network.broadcast.mockImplementation((msg: any) => {
            const handler = peerA.network.onMessage.mock.calls[0]?.[0];
            if (handler) setImmediate(() => handler(msg, 'peerB', 'local'));
        });
        peerB.network.send.mockImplementation((msg: any, target: string) => {
            const handler = peerA.network.onMessage.mock.calls[0]?.[0];
            if (handler) setImmediate(() => handler(msg, 'peerB', 'local'));
        });

        // Wire Peer A and Peer B RPC actions
        const wireRoom = (src: any, dst: any, srcPeerId: string) => {
            const originalMakeAction = src.room.makeAction;
            src.room.makeAction = (name: string) => {
                const [_, get] = originalMakeAction(name);
                const send = (data: any, targetPeerId: string) => {
                    const handler = dst.room._handlers.get(name);
                    if (handler) {
                        setTimeout(() => handler(data, srcPeerId), 10);
                    }
                };
                return [send, get];
            };
        };

        wireRoom(peerA, peerB, 'peerA');
        wireRoom(peerB, peerA, 'peerB');

        // Instantiate Services for Peer A
        orchestratorA = new SyncOrchestrator(
            peerA.app,
            peerA.events,
            peerA.loroService,
            peerA.noteBlob,
            peerA.network,
            { getState: () => SystemState.READY, onStateChange: jest.fn() } as any,
            peerA.reconciler,
            peerA.conflict,
            peerA.reconciliationState,
            peerA.treeIndex
        );

        transferA = new FileTransferService(
            peerA.app,
            peerA.loroService,
            peerA.network,
            peerA.noteBlob,
            { maxSyncFileSize: 10 } as any,
            null as any,
            peerA.reconciler,
            orchestratorA
        );
        orchestratorA.setFileTransfer(transferA);
        orchestratorA.initialize();
        transferA.initialize();

        // Instantiate Services for Peer B
        orchestratorB = new SyncOrchestrator(
            peerB.app,
            peerB.events,
            peerB.loroService,
            peerB.noteBlob,
            peerB.network,
            { getState: () => SystemState.READY, onStateChange: jest.fn() } as any,
            peerB.reconciler,
            peerB.conflict,
            peerB.reconciliationState,
            peerB.treeIndex
        );

        transferB = new FileTransferService(
            peerB.app,
            peerB.loroService,
            peerB.network,
            peerB.noteBlob,
            { maxSyncFileSize: 10 } as any,
            null as any,
            peerB.reconciler,
            orchestratorB
        );
        orchestratorB.setFileTransfer(transferB);
        orchestratorB.initialize();
        transferB.initialize();

        // Capture message handlers
        handlerA = peerA.network.onMessage.mock.calls[0]?.[0];
        handlerB = peerB.network.onMessage.mock.calls[0]?.[0];

        // Trigger Peer Join (if listeners are registered)
        if (peerA.network.onPeerJoin.mock.calls[0]) peerA.network.onPeerJoin.mock.calls[0][0]('peerB', 'local');
        if (peerB.network.onPeerJoin.mock.calls[0]) peerB.network.onPeerJoin.mock.calls[0][0]('peerA', 'local');
    });

    afterEach(async () => {
        transferA.destroy();
        transferB.destroy();
        orchestratorA.destroy();
        orchestratorB.destroy();
        await peerA.loroService.destroy();
        await peerB.loroService.destroy();
    });

    it('should sync binary content on initial addition', async () => {
        logger.info('[TEST] Starting Binary Sync Test');
        const fileName = 'test-image.png';
        const fileData = new Uint8Array([1, 2, 3, 4]);
        
        // 1. Peer A creates a binary file on "disk"
        await peerA.mockFs.writeBinary(fileName, fileData);
        
        // 2. Peer A reconciler handles the create event
        await peerA.reconciler.handleLocalEvent({ type: 'create', path: fileName, isFolder: false });
        peerA.loroService.doc.commit();

        const nodeId = peerA.loroService.getIDByPath(fileName);
        expect(nodeId).toBeDefined();

        const nodeIdA = peerA.loroService.getIDByPath(fileName);
        const metaA = peerA.loroService.syncableDoc.getMetadata(nodeIdA!);
        const hash = metaA!.hash!;

        // Prepare listener on Peer B
        const transferComplete = new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Binary transfer timed out')), 30000);
            peerB.events.on('file:transfer-complete', (info) => {
                logger.info('[TEST] Received file:transfer-complete on Peer B:', info);
                if (info.hash === hash) {
                    clearTimeout(timeout);
                    resolve();
                }
            });
        });

        // Trigger structural sync manually for the test
        const structuralUpdate = peerA.loroService.exportUpdate();
        handlerB({ type: 'update', payload: structuralUpdate }, 'peer-A', 'local');

        // Wait for Peer B to process structural update and trigger reconciliation
        await new Promise(resolve => setTimeout(resolve, 100));
        await peerB.loroService.applyToDisk();

        // 2. Verify Peer B has the node in structural tree
        const nodeIdB = peerB.loroService.getIDByPath(fileName);
        expect(nodeIdB).toBe(nodeId);

        // 3. Verify Peer B has the correct hash in registry
        const metaB = peerB.loroService.syncableDoc.getMetadata(nodeIdB!);
        expect(metaB?.hash).toBeDefined();
        const expectedHash = metaB!.hash!;

        // 4. Wait for P2P transfer to complete
        logger.info('[TEST] Awaiting binary transfer completion...');
        await transferComplete;
        logger.info('[TEST] Binary transfer completed successfully');

        // 4. Verify Peer B has the ACTUAL DATA in storage
        const dataB = await peerB.noteBlob.getStoredSnapshot(expectedHash);
        
        expect(dataB).toBeDefined();
        if (dataB) {
            expect(Buffer.from(dataB)).toEqual(Buffer.from(fileData));
        }
    });
});
