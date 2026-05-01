import { NetworkManager } from '../src/core/engine/network-manager.service';
import { TrysteroAdapter } from '../src/adapters/network/trystero-adapter';
import { P2PSettings } from '../src/settings';

describe('Slice 2 Integration: TrysteroAdapter & NetworkManager', () => {
    let manager: NetworkManager;
    let adapter: TrysteroAdapter;
    let mockRoom: any;
    let mockJoinRoom: jest.Mock;

    beforeEach(() => {
        mockRoom = {
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            leave: jest.fn(),
            getPeers: jest.fn().mockReturnValue([]),
            makeAction: jest.fn().mockReturnValue([jest.fn(), jest.fn()])
        };
        mockJoinRoom = jest.fn().mockReturnValue(mockRoom);
        
        manager = new NetworkManager();
        adapter = new TrysteroAdapter('webrtc-test', mockJoinRoom);
        manager.registerAdapter(adapter);
    });

    it('should propagate peer join from Trystero room through NetworkManager', async () => {
        const joinCallback = jest.fn();
        manager.onPeerJoin(joinCallback);

        // Connect the adapter (which connects the room)
        await adapter.connect('test-room', {} as P2PSettings);
        
        // Simulate a Trystero peer join
        const internalJoinCallback = mockRoom.onPeerJoin.mock.calls[0][0];
        internalJoinCallback('peer-abc');

        expect(joinCallback).toHaveBeenCalledWith('peer-abc', 'webrtc-test');
    });

    it('should propagate peer leave from Trystero room through NetworkManager', async () => {
        const leaveCallback = jest.fn();
        manager.onPeerLeave(leaveCallback);

        // Connect the adapter
        await adapter.connect('test-room', {} as P2PSettings);
        
        // Simulate a Trystero peer leave
        const internalLeaveCallback = mockRoom.onPeerLeave.mock.calls[0][0];
        internalLeaveCallback('peer-xyz');

        expect(leaveCallback).toHaveBeenCalledWith('peer-xyz', 'webrtc-test');
    });

    it('should aggregate peers from multiple Trystero adapters', async () => {
        const mockRoom2 = {
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            leave: jest.fn(),
            getPeers: jest.fn().mockReturnValue(['peer-on-adapter-2']),
            makeAction: jest.fn().mockReturnValue([jest.fn(), jest.fn()])
        };
        const mockJoinRoom2 = jest.fn().mockReturnValue(mockRoom2);
        const adapter2 = new TrysteroAdapter('mqtt-test', mockJoinRoom2);
        
        manager.registerAdapter(adapter2);

        mockRoom.getPeers.mockReturnValue(['peer-on-adapter-1']);

        await adapter.connect('test-room', {} as P2PSettings);
        await adapter2.connect('test-room', {} as P2PSettings);

        const allPeers = manager.getPeers();
        expect(allPeers).toHaveLength(2);
        expect(allPeers).toContainEqual({ peerId: 'peer-on-adapter-1', adapterId: 'webrtc-test' });
        expect(allPeers).toContainEqual({ peerId: 'peer-on-adapter-2', adapterId: 'mqtt-test' });
    });
});
