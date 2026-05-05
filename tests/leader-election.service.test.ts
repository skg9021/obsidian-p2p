import { LeaderElectionService } from '../src/core/engine/leader-election.service';
import { LoroService } from '../src/core/engine/loro.service';

describe('LeaderElectionService', () => {
    let mockLoroService: any;
    let mockProviderManager: any;
    let mockEvents: any;
    let service: LeaderElectionService;
    let eventListeners: Record<string, Function[]> = {};

    beforeEach(() => {
        eventListeners = {};
        
        mockLoroService = {
            doc: {
                peerIdStr: '100'
            }
        };

        mockProviderManager = {
            getPeers: jest.fn().mockReturnValue([])
        };

        mockEvents = {
            on: jest.fn((event: string, callback: Function) => {
                if (!eventListeners[event]) eventListeners[event] = [];
                eventListeners[event].push(callback);
            }),
            off: jest.fn(),
        };
    });

    afterEach(() => {
        if (service) service.destroy();
        jest.restoreAllMocks();
    });

    // Helper to simulate an event
    const triggerEvent = (event: string) => {
        if (eventListeners[event]) {
            eventListeners[event].forEach(cb => cb());
        }
    };

    it('should default to being leader if no other peers exist', () => {
        service = new LeaderElectionService(mockLoroService as any, mockProviderManager as any, mockEvents as any);
        
        // Initial check happens in constructor (setTimeout 1000)
        // We'll manually trigger evaluateLeadership logic via event for immediate testing
        triggerEvent('loro:peers-updated');

        expect(service.getIsLeader()).toBe(true);
    });

    it('should become leader if it has the lowest peer ID', () => {
        mockProviderManager.getPeers.mockReturnValue([
            { peerId: '200', adapterId: 'adapter1' },
            { peerId: '300', adapterId: 'adapter1' }
        ]);
        
        service = new LeaderElectionService(mockLoroService as any, mockProviderManager as any, mockEvents as any);
        triggerEvent('loro:peers-updated');

        expect(service.getIsLeader()).toBe(true);
    });

    it('should NOT be leader if another peer has a lower peer ID', () => {
        mockProviderManager.getPeers.mockReturnValue([
            { peerId: '050', adapterId: 'adapter1' },
            { peerId: '200', adapterId: 'adapter1' }
        ]);
        
        service = new LeaderElectionService(mockLoroService as any, mockProviderManager as any, mockEvents as any);
        triggerEvent('loro:peers-updated');

        expect(service.getIsLeader()).toBe(false);
    });

    it('should transfer leadership when a peer with a lower ID disconnects', () => {
        const listener = jest.fn();
        
        // Initial state: Peer 050 is leader, we are not
        mockProviderManager.getPeers.mockReturnValue([{ peerId: '050', adapterId: 'adapter1' }]);
        
        service = new LeaderElectionService(mockLoroService as any, mockProviderManager as any, mockEvents as any);
        service.onLeaderChange(listener);
        triggerEvent('loro:peers-updated');
        
        expect(service.getIsLeader()).toBe(false);
        expect(listener).not.toHaveBeenCalledWith(true);

        // Peer 050 disconnects
        mockProviderManager.getPeers.mockReturnValue([]);
        triggerEvent('loro:peers-updated');

        // Now we are the lowest ID (100)
        expect(service.getIsLeader()).toBe(true);
        expect(listener).toHaveBeenCalledWith(true);
    });
});
