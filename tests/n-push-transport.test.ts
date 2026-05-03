
import { ProviderManager } from '../src/core/engine/provider-manager.service';
import { LoroProvider } from '../src/adapters/network/loro-trystero-provider';
import { EphemeralStore } from 'loro-crdt';
import { encode } from '@msgpack/msgpack';
import { Events } from 'obsidian';

jest.mock('obsidian', () => ({
    Events: class {
        trigger = jest.fn();
        on = jest.fn();
    },
    debounce: (fn: any) => fn,
}));

describe.skip('ProviderManager (Legacy n-push - Migrated to SyncOrchestrator)', () => {
    let manager: ProviderManager;
    let mockEvents: Events;
    let mockNetworkManager: any;

    beforeEach(() => {
        mockEvents = new Events();
        mockNetworkManager = {
            registerAdapter: jest.fn(),
            broadcast: jest.fn(),
            send: jest.fn(),
            onMessage: jest.fn(),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            getPeers: jest.fn().mockReturnValue([]),
            destroy: jest.fn()
        };
        manager = new ProviderManager(mockEvents, mockNetworkManager);
    });

    it('should broadcast note push batches to all connected strategies', () => {
        const mockProvider = {
            broadcastNotePush: jest.fn(),
        };
        const mockStrategy: any = {
            id: 'test',
            name: 'Test',
            isConnected: () => true,
            provider: mockProvider,
            initialize: jest.fn(),
            connect: jest.fn(),
            disconnect: jest.fn(),
            destroy: jest.fn(),
            getSignalingStatus: jest.fn(),
            getPeers: jest.fn().mockReturnValue([]),
            onPeerUpdate: jest.fn(),
            onStatusChanged: jest.fn(),
            onSignalingStatusChanged: jest.fn(),
            getUnderlyingProvider: () => mockProvider,
        };

        manager.registerStrategy(mockStrategy);

        const batches = [
            { nodeId: 'node1', update: new Uint8Array([1, 2, 3]) },
            { nodeId: 'node2', update: new Uint8Array([4, 5, 6]) },
        ];

        manager.broadcastNotePush(batches);

        expect(mockProvider.broadcastNotePush).toHaveBeenCalledWith(batches);
    });

    it('should trigger note:push-received when a strategy provider receives n-push', () => {
        let pushCallback: any;
        const mockProvider = {
            setNoteSyncCallbacks: jest.fn().mockImplementation((onUpdate, onPush) => {
                pushCallback = onPush;
            }),
        };
        const mockStrategy: any = {
            id: 'test',
            isConnected: () => true,
            provider: mockProvider,
            onPeerUpdate: jest.fn(),
            onStatusChanged: jest.fn().mockImplementation((cb) => {
                // Simulate connection to trigger setupNoteSyncCallbacks
                cb('connected');
            }),
            onSignalingStatusChanged: jest.fn(),
        };

        manager.registerStrategy(mockStrategy);

        const batches = [
            { nodeId: 'node1', update: new Uint8Array([1, 2, 3]) },
        ];

        pushCallback(batches);

        expect(mockEvents.trigger).toHaveBeenCalledWith('note:push-received', batches);
    });
});

describe.skip('LoroProvider (Legacy n-push - Migrated to SyncOrchestrator)', () => {
    let provider: LoroProvider;
    let mockRoom: any;
    let mockCore: any;
    let mockEphemeral: any;
    let sendActions: Record<string, jest.Mock>;
    let getActions: Record<string, (data: any, peerId: string) => void>;

    beforeEach(async () => {
        sendActions = {};
        getActions = {};
        mockRoom = {
            makeAction: jest.fn().mockImplementation((name) => {
                const send = jest.fn();
                const get = jest.fn().mockImplementation((handler) => {
                    getActions[name] = handler;
                });
                sendActions[name] = send;
                return [send, get];
            }),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            leave: jest.fn(),
        };
        mockCore = {
            doc: {
                peerIdStr: 'test-peer',
                version: () => ({ encode: () => new Uint8Array() }),
                frontiers: () => [],
                frontiersToVV: () => new Uint8Array(),
                subscribeLocalUpdates: jest.fn().mockReturnValue(jest.fn()),
            },
        };
        mockEphemeral = {
            subscribe: jest.fn().mockReturnValue(jest.fn()),
            get: jest.fn(),
        };

        provider = new LoroProvider(
            mockCore,
            mockRoom,
            mockEphemeral as any,
            { roomName: 'test', clientId: 'test', source: 'local' }
        );
    });

    it('should broadcast n-push with encoded batches', () => {
        const batches = [
            { nodeId: 'node1', update: new Uint8Array([1, 2, 3]) },
        ];

        provider.broadcastNotePush(batches);

        expect(sendActions['n-push']).toHaveBeenCalled();
        const sentData = sendActions['n-push'].mock.calls[0][0];
        expect(sentData).toBeDefined();
    });

    it('should handle incoming n-push and trigger onPush callback', () => {
        const onPush = jest.fn();
        provider.setNoteSyncCallbacks(jest.fn(), onPush);

        const batches = [
            { nodeId: 'node1', update: new Uint8Array([1, 2, 3]) },
            { nodeId: 'node2', update: new Uint8Array([4, 5, 6]) },
        ];
        const encoded = encode({ batches });

        getActions['n-push'](encoded, 'peer1');

        expect(onPush).toHaveBeenCalledWith(batches);
    });
});
