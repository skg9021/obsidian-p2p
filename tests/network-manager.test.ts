import { NetworkManager } from '../src/core/engine/network-manager.service';
import { INetworkAdapter, SyncMessage } from '../src/core/interfaces';
import { P2PSettings } from '../src/settings';

describe('NetworkManager', () => {
    let manager: NetworkManager;

    beforeEach(() => {
        manager = new NetworkManager();
    });

    const createMockAdapter = (id: string): jest.Mocked<INetworkAdapter> => ({
        id,
        connect: jest.fn().mockResolvedValue(undefined),
        disconnect: jest.fn().mockResolvedValue(undefined),
        broadcast: jest.fn(),
        send: jest.fn(),
        onMessage: jest.fn(),
        onPeerJoin: jest.fn(),
        onPeerLeave: jest.fn(),
        getPeers: jest.fn().mockReturnValue([]),
        getStatus: jest.fn().mockReturnValue('disconnected'),
        destroy: jest.fn()
    });

    it('should be instantiable', () => {
        expect(manager).toBeDefined();
        expect(manager.getAdapters()).toHaveLength(0);
    });

    it('should register an adapter', () => {
        const mockAdapter = createMockAdapter('mock');
        manager.registerAdapter(mockAdapter);
        expect(manager.getAdapters()).toHaveLength(1);
        expect(manager.getAdapters()[0].id).toBe('mock');
    });

    it('should aggregate peer join events', () => {
        let capturedPeerId = '';
        let capturedAdapterId = '';
        
        const mockAdapter = createMockAdapter('mock-adapter');
        mockAdapter.onPeerJoin.mockImplementation((cb) => {
            cb('peer-123');
        });

        manager.onPeerJoin((peerId, adapterId) => {
            capturedPeerId = peerId;
            capturedAdapterId = adapterId;
        });

        manager.registerAdapter(mockAdapter);

        expect(capturedPeerId).toBe('peer-123');
        expect(capturedAdapterId).toBe('mock-adapter');
    });

    it('should aggregate peer leave events', () => {
        let capturedPeerId = '';
        let capturedAdapterId = '';
        
        const mockAdapter = createMockAdapter('mock-adapter');
        mockAdapter.onPeerLeave.mockImplementation((cb) => {
            cb('peer-123');
        });

        manager.onPeerLeave((peerId, adapterId) => {
            capturedPeerId = peerId;
            capturedAdapterId = adapterId;
        });

        manager.registerAdapter(mockAdapter);

        expect(capturedPeerId).toBe('peer-123');
        expect(capturedAdapterId).toBe('mock-adapter');
    });

    it('should aggregate message events', () => {
        let capturedMsg: SyncMessage | null = null;
        let capturedPeerId = '';
        let capturedAdapterId = '';
        
        const mockAdapter = createMockAdapter('mock-adapter');
        mockAdapter.onMessage.mockImplementation((cb) => {
            cb({ type: 'f-probe', payload: 'test' }, 'peer-123');
        });

        manager.onMessage((msg, peerId, adapterId) => {
            capturedMsg = msg;
            capturedPeerId = peerId;
            capturedAdapterId = adapterId;
        });

        manager.registerAdapter(mockAdapter);

        expect(capturedMsg?.type).toBe('f-probe');
        expect(capturedPeerId).toBe('peer-123');
        expect(capturedAdapterId).toBe('mock-adapter');
    });

    it('should broadcast to all adapters', () => {
        const mockAdapter1 = createMockAdapter('adapter1');
        const mockAdapter2 = createMockAdapter('adapter2');

        manager.registerAdapter(mockAdapter1);
        manager.registerAdapter(mockAdapter2);

        const msg: SyncMessage = { type: 'f-probe', payload: 'test-hash' };
        manager.broadcast(msg);

        expect(mockAdapter1.broadcast).toHaveBeenCalledWith(msg);
        expect(mockAdapter2.broadcast).toHaveBeenCalledWith(msg);
    });

    it('should send message to specific adapter', () => {
        const mockAdapter1 = createMockAdapter('adapter1');
        const mockAdapter2 = createMockAdapter('adapter2');

        manager.registerAdapter(mockAdapter1);
        manager.registerAdapter(mockAdapter2);

        const msg: SyncMessage = { type: 'f-probe', payload: 'test' };
        manager.send(msg, 'peer-123', 'adapter1');

        expect(mockAdapter1.send).toHaveBeenCalledWith(msg, 'peer-123');
        expect(mockAdapter2.send).not.toHaveBeenCalled();
    });

    it('should send message to all adapters seeing the peer if no adapterId specified', () => {
        const mockAdapter1 = createMockAdapter('adapter1');
        mockAdapter1.getPeers.mockReturnValue(['peer-123']);
        
        const mockAdapter2 = createMockAdapter('adapter2');
        mockAdapter2.getPeers.mockReturnValue(['other-peer']);

        manager.registerAdapter(mockAdapter1);
        manager.registerAdapter(mockAdapter2);

        const msg: SyncMessage = { type: 'f-probe', payload: 'test' };
        manager.send(msg, 'peer-123');

        expect(mockAdapter1.send).toHaveBeenCalledWith(msg, 'peer-123');
        expect(mockAdapter2.send).not.toHaveBeenCalled();
    });

    it('should connect all adapters', async () => {
        const mockAdapter1 = createMockAdapter('adapter1');
        const mockAdapter2 = createMockAdapter('adapter2');

        manager.registerAdapter(mockAdapter1);
        manager.registerAdapter(mockAdapter2);

        await manager.connectAll('test-room', {} as P2PSettings);

        expect(mockAdapter1.connect).toHaveBeenCalledWith('test-room', {});
        expect(mockAdapter2.connect).toHaveBeenCalledWith('test-room', {});
    });

    it('should disconnect all adapters', () => {
        const mockAdapter1 = createMockAdapter('adapter1');

        manager.registerAdapter(mockAdapter1);
        manager.disconnectAll();

        expect(mockAdapter1.disconnect).toHaveBeenCalled();
    });

    it('should return aggregated peers', () => {
        const mockAdapter1 = createMockAdapter('adapter1');
        mockAdapter1.getPeers.mockReturnValue(['peer-1', 'peer-2']);
        
        const mockAdapter2 = createMockAdapter('adapter2');
        mockAdapter2.getPeers.mockReturnValue(['peer-3']);

        manager.registerAdapter(mockAdapter1);
        manager.registerAdapter(mockAdapter2);

        const allPeers = manager.getPeers();
        expect(allPeers).toHaveLength(3);
        expect(allPeers).toContainEqual({ peerId: 'peer-1', adapterId: 'adapter1' });
        expect(allPeers).toContainEqual({ peerId: 'peer-3', adapterId: 'adapter2' });
    });

    it('should destroy all adapters', () => {
        const mockAdapter1 = createMockAdapter('adapter1');

        manager.registerAdapter(mockAdapter1);
        manager.destroy();

        expect(mockAdapter1.destroy).toHaveBeenCalled();
        expect(manager.getAdapters()).toHaveLength(0);
    });
});
