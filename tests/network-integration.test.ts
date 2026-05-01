import { NetworkManager } from '../src/core/engine/network-manager.service';
import { TrysteroAdapter } from '../src/adapters/network/trystero-adapter';
import { P2PSettings } from '../src/settings';

describe('Network Integration: Manager + TrysteroAdapter', () => {
    let manager: NetworkManager;
    let mockRoom: any;
    let mockJoinRoom: jest.Mock;
    let adapter: TrysteroAdapter;

    beforeEach(() => {
        manager = new NetworkManager();
        mockRoom = {
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            leave: jest.fn(),
            getPeers: jest.fn().mockReturnValue([]),
            makeAction: jest.fn().mockReturnValue([jest.fn(), jest.fn()])
        };
        mockJoinRoom = jest.fn().mockReturnValue(mockRoom);
        adapter = new TrysteroAdapter('webrtc-adapter', mockJoinRoom);
    });

    it('should propagate peer join from Trystero room through NetworkManager', async () => {
        const capturedPeers: Array<{peerId: string, adapterId: string}> = [];
        
        // 1. Setup NetworkManager listener
        manager.onPeerJoin((peerId, adapterId) => {
            capturedPeers.push({ peerId, adapterId });
        });

        // 2. Register and connect adapter
        manager.registerAdapter(adapter);
        await adapter.connect('test-room', { secretKey: 'test' } as P2PSettings);

        // 3. Simulate Trystero peer join
        const internalJoinCallback = mockRoom.onPeerJoin.mock.calls[0][0];
        internalJoinCallback('peer-abc');

        // 4. Verify propagation
        expect(capturedPeers).toHaveLength(1);
        expect(capturedPeers[0]).toEqual({
            peerId: 'peer-abc',
            adapterId: 'webrtc-adapter'
        });
    });

    it('should propagate peer leave from Trystero room through NetworkManager', async () => {
        const capturedPeers: Array<{peerId: string, adapterId: string}> = [];
        
        manager.onPeerLeave((peerId, adapterId) => {
            capturedPeers.push({ peerId, adapterId });
        });

        manager.registerAdapter(adapter);
        await adapter.connect('test-room', {} as P2PSettings);

        const internalLeaveCallback = mockRoom.onPeerLeave.mock.calls[0][0];
        internalLeaveCallback('peer-xyz');

        expect(capturedPeers).toHaveLength(1);
        expect(capturedPeers[0]).toEqual({
            peerId: 'peer-xyz',
            adapterId: 'webrtc-adapter'
        });
    });

    it('should not throw when broadcasting or sending messages (even if not yet fully implemented)', async () => {
        manager.registerAdapter(adapter);
        await adapter.connect('test-room', {} as P2PSettings);

        const msg: any = { type: 'loro-upd', payload: new Uint8Array() };
        
        expect(() => manager.broadcast(msg)).not.toThrow();
        expect(() => manager.send(msg, 'peer-123')).not.toThrow();
    });
});
