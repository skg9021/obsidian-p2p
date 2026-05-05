import { NetworkManager } from '../src/core/engine/network-manager.service';
import { INetworkAdapter } from '../src/core/interfaces';

describe('Network Fault Tolerance', () => {
    let manager: NetworkManager;

    beforeEach(() => {
        manager = new NetworkManager();
    });

    const createMockAdapter = (id: string, status: any = 'connected'): jest.Mocked<INetworkAdapter> => ({
        id,
        connect: jest.fn().mockResolvedValue(undefined),
        disconnect: jest.fn().mockResolvedValue(undefined),
        broadcast: jest.fn(),
        send: jest.fn(),
        onMessage: jest.fn(),
        onPeerJoin: jest.fn(),
        onPeerLeave: jest.fn(),
        getPeers: jest.fn().mockReturnValue([]),
        getStatus: jest.fn().mockReturnValue(status),
        destroy: jest.fn()
    });

    it('should handle null or undefined adapters in the list (defensive check)', () => {
        const healthyAdapter = createMockAdapter('healthy');
        healthyAdapter.getPeers.mockReturnValue(['peer1']);

        manager.registerAdapter(healthyAdapter);
        
        // Force a null into the private adapters array
        (manager as any).adapters.push(null);

        // This should NOT throw "Cannot read properties of null (reading 'getPeers')"
        const peers = manager.getPeers();
        
        expect(peers).toHaveLength(1);
    });

    it('should filter out peers from non-connected adapters', () => {
        const connectingAdapter = createMockAdapter('connecting', 'connecting');
        connectingAdapter.getPeers.mockReturnValue(['peer1']);
        
        const connectedAdapter = createMockAdapter('connected', 'connected');
        connectedAdapter.getPeers.mockReturnValue(['peer2']);

        manager.registerAdapter(connectingAdapter);
        manager.registerAdapter(connectedAdapter);

        const peers = manager.getPeers();
        expect(peers).toHaveLength(1);
        expect(peers[0].peerId).toBe('peer2');
    });
});

import { TrysteroAdapter } from '../src/adapters/network/trystero-adapter';

describe('TrysteroAdapter Fault Tolerance', () => {
    let mockRoom: any;
    let joinRoom: jest.Mock;
    let adapter: TrysteroAdapter;

    beforeEach(() => {
        mockRoom = {
            makeAction: jest.fn().mockReturnValue([jest.fn(), jest.fn()]),
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            getPeers: jest.fn().mockReturnValue({}),
            leave: jest.fn()
        };
        joinRoom = jest.fn().mockReturnValue(mockRoom);
        adapter = new TrysteroAdapter('test', joinRoom);
    });

    it('should transition to error if getPeers throws', async () => {
        await adapter.connect('room', {} as any);
        expect(adapter.getStatus()).toBe('connected');

        mockRoom.getPeers.mockImplementation(() => {
            throw new Error('Trystero Crash');
        });

        const peers = adapter.getPeers();
        expect(peers).toEqual([]);
        expect(adapter.getStatus()).toBe('error');
    });

    it('should handle room missing getPeers method', async () => {
        delete mockRoom.getPeers;
        await adapter.connect('room', {} as any);
        
        const peers = adapter.getPeers();
        expect(peers).toEqual([]);
        // Should log warning but not necessarily move to error if it's just missing
    });

    it('should allow reconnection if in error state', async () => {
        // First connection fails
        joinRoom.mockImplementationOnce(() => { throw new Error('First Fail'); });
        
        try {
            await adapter.connect('room', {} as any);
        } catch (e) {}
        
        expect(adapter.getStatus()).toBe('error');

        // Second connection succeeds
        joinRoom.mockReturnValue(mockRoom);
        await adapter.connect('room', {} as any);
        
        expect(adapter.getStatus()).toBe('connected');
        expect(joinRoom).toHaveBeenCalledTimes(2);
    });
});
