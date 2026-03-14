import { LeaderElectionService } from '../src/services/leader-election.service';

describe('LeaderElectionService', () => {
    let mockYjsService: any;
    let mockAwareness: any;
    let service: LeaderElectionService;
    let awarenessListeners: Record<string, Function[]> = {};

    beforeEach(() => {
        awarenessListeners = {};
        
        mockAwareness = {
            clientID: 100, // Our client ID
            getStates: jest.fn().mockReturnValue(new Map()),
            on: jest.fn((event: string, callback: Function) => {
                if (!awarenessListeners[event]) awarenessListeners[event] = [];
                awarenessListeners[event].push(callback);
            }),
            off: jest.fn(),
        };

        mockYjsService = {
            awareness: mockAwareness
        };

        // Suppress logger in tests
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'info').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        if (service) service.destroy();
        jest.restoreAllMocks();
    });

    // Helper to simulate an awareness 'change' event
    const triggerAwarenessChange = () => {
        if (awarenessListeners['change']) {
            awarenessListeners['change'].forEach(cb => cb());
        }
    };

    it('should default to not being leader if no states exist', () => {
        mockAwareness.getStates.mockReturnValue(new Map());
        service = new LeaderElectionService(mockYjsService as any);
        
        // The service triggers an initial evaluateTimeout, but we can also force it via event
        triggerAwarenessChange();

        expect(service.getIsLeader()).toBe(false);
    });

    it('should become leader if it has the lowest clientID', () => {
        // Map of clientID -> state
        const states = new Map([
            [100, {}], // Us
            [200, {}], // Someone else
            [300, {}]  // Someone else
        ]);
        mockAwareness.getStates.mockReturnValue(states);
        
        service = new LeaderElectionService(mockYjsService as any);
        triggerAwarenessChange();

        expect(service.getIsLeader()).toBe(true);
    });

    it('should NOT be leader if another peer has a lower clientID', () => {
        const states = new Map([
            [50, {}],  // Lower ID peer!
            [100, {}], // Us
            [200, {}]
        ]);
        mockAwareness.getStates.mockReturnValue(states);
        
        service = new LeaderElectionService(mockYjsService as any);
        triggerAwarenessChange();

        expect(service.getIsLeader()).toBe(false);
    });

    it('should transfer leadership when a peer with a lower ID disconnects', () => {
        const listener = jest.fn();
        
        // Initial state: Peer 50 is leader, we are not
        const states = new Map([[50, {}], [100, {}]]);
        mockAwareness.getStates.mockReturnValue(states);
        
        service = new LeaderElectionService(mockYjsService as any);
        service.onLeaderChange(listener);
        triggerAwarenessChange();
        
        expect(service.getIsLeader()).toBe(false);
        expect(listener).not.toHaveBeenCalledWith(true);

        // Peer 50 disconnects (state is removed from awareness)
        states.delete(50);
        triggerAwarenessChange();

        // Now we are the lowest ID (100)
        expect(service.getIsLeader()).toBe(true);
        expect(listener).toHaveBeenCalledWith(true);
    });

    it('should relinquish leadership when a peer with a lower ID joins', () => {
        const listener = jest.fn();
        
        // Initial state: We are alone, so we are leader
        const states = new Map([[100, {}]]);
        mockAwareness.getStates.mockReturnValue(states);
        
        service = new LeaderElectionService(mockYjsService as any);
        service.onLeaderChange(listener);
        triggerAwarenessChange();
        
        expect(service.getIsLeader()).toBe(true);
        expect(listener).toHaveBeenCalledWith(true);
        listener.mockClear();

        // Peer 10 joins
        states.set(10, {});
        triggerAwarenessChange();

        // We are no longer leader
        expect(service.getIsLeader()).toBe(false);
        expect(listener).toHaveBeenCalledWith(false);
    });
});
