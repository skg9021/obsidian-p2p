import { TrysteroAdapter } from '../src/adapters/network/trystero-adapter';
import { P2PSettings } from '../src/settings';

describe('TrysteroAdapter', () => {
    let adapter: TrysteroAdapter;
    let mockRoom: any;
    let mockJoinRoom: jest.Mock;

    beforeEach(() => {
        mockRoom = {
            onPeerJoin: jest.fn(),
            onPeerLeave: jest.fn(),
            leave: jest.fn(),
            getPeers: jest.fn().mockReturnValue(['peer1', 'peer2']),
            makeAction: jest.fn().mockReturnValue([jest.fn(), jest.fn()])
        };
        mockJoinRoom = jest.fn().mockReturnValue(mockRoom);
        adapter = new TrysteroAdapter('test-adapter', mockJoinRoom);
    });

    it('should be instantiable', () => {
        expect(adapter).toBeDefined();
        expect(adapter.id).toBe('test-adapter');
        expect(adapter.getStatus()).toBe('disconnected');
    });

    it('should connect and setup listeners', async () => {
        const settings = { secretKey: 'key' } as P2PSettings;
        await adapter.connect('test-room', settings);
        
        expect(mockJoinRoom).toHaveBeenCalledWith(
            expect.objectContaining({ appId: 'obsidian-p2p-sync', password: 'key' }),
            'test-room'
        );
        expect(mockRoom.onPeerJoin).toHaveBeenCalled();
        expect(mockRoom.onPeerLeave).toHaveBeenCalled();
        expect(adapter.getStatus()).toBe('connected');
    });

    it('should propagate peer join events', async () => {
        const joinCallback = jest.fn();
        adapter.onPeerJoin(joinCallback);

        await adapter.connect('test-room', {} as P2PSettings);
        
        // Trigger the callback registered in mockRoom.onPeerJoin
        const internalJoinCallback = mockRoom.onPeerJoin.mock.calls[0][0];
        internalJoinCallback('new-peer');

        expect(joinCallback).toHaveBeenCalledWith('new-peer');
    });

    it('should propagate peer leave events', async () => {
        const leaveCallback = jest.fn();
        adapter.onPeerLeave(leaveCallback);

        await adapter.connect('test-room', {} as P2PSettings);
        
        // Trigger the callback registered in mockRoom.onPeerLeave
        const internalLeaveCallback = mockRoom.onPeerLeave.mock.calls[0][0];
        internalLeaveCallback('gone-peer');

        expect(leaveCallback).toHaveBeenCalledWith('gone-peer');
    });

    it('should disconnect and cleanup', async () => {
        await adapter.connect('test-room', {} as P2PSettings);
        await adapter.disconnect();
        expect(mockRoom.leave).toHaveBeenCalled();
        expect(adapter.getStatus()).toBe('disconnected');
    });

    it('should return peers from room', async () => {
        await adapter.connect('test-room', {} as P2PSettings);
        expect(adapter.getPeers()).toEqual(['peer1', 'peer2']);
    });

    it('should return empty peer list if not connected', () => {
        expect(adapter.getPeers()).toEqual([]);
    });

    it('should destroy adapter', async () => {
        await adapter.connect('test-room', {} as P2PSettings);
        adapter.destroy();
        expect(mockRoom.leave).toHaveBeenCalled();
        expect(adapter.getStatus()).toBe('disconnected');
    });
});
