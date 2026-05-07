import { P2PBootstrapper } from '../src/bootstrapper';
import { Events, Plugin, App, Notice } from 'obsidian';
import { P2PSettings } from '../src/settings';
import { SystemState } from '../src/core/interfaces';

// Mock dependencies
jest.mock('obsidian');
jest.mock('loro-crdt', () => ({
    initLoro: jest.fn().mockResolvedValue(undefined)
}), { virtual: true });

jest.mock('../src/utils/logger');
jest.mock('../src/adapters/storage/indexed-db.provider');
jest.mock('../src/core/engine/doc-repository.service');
jest.mock('../src/core/engine/network-manager.service');
jest.mock('../src/adapters/network/trystero-adapter');
jest.mock('../src/core/engine/loro-core');
jest.mock('../src/core/engine/conflict-resolver');
jest.mock('../src/core/engine/presence.service');
jest.mock('../src/core/engine/history.service');
jest.mock('../src/core/engine/loro.service');
jest.mock('../src/core/engine/sync-orchestrator');
jest.mock('../src/core/engine/file-transfer.service');
jest.mock('../src/core/reconciler/vault-reconciler.service');
jest.mock('../src/core/reconciler/reconciliation-state');
jest.mock('../src/core/engine/tree-index.service');
jest.mock('../src/core/reconciler/vault-filter');
jest.mock('../src/adapters/obsidian/obsidian-filesystem');
jest.mock('../src/adapters/obsidian/loro-syncable-document');
jest.mock('../src/adapters/obsidian/obsidian-vault-watcher');
jest.mock('../src/core/engine/asset-prober.service');
jest.mock('../src/core/engine/chunk-engine.service');
jest.mock('../src/adapters/storage/s3-fallback.service');
jest.mock('../src/adapters/storage/s3-sync.service');
jest.mock('../src/core/engine/config-sharing.service');
jest.mock('../src/adapters/network/local-server.service');
jest.mock('../src/adapters/network/local-network-host-election.service');
jest.mock('../src/security');

jest.mock('../src/mqtt-patched', () => ({
    joinRoom: jest.fn()
}));
jest.mock('@trystero-p2p/firebase', () => ({
    joinRoom: jest.fn()
}), { virtual: true });
jest.mock('../src/adapters/network/trystero-local-strategy', () => ({
    joinRoom: jest.fn()
}));

describe('P2PBootstrapper Fault Isolation', () => {
    let bootstrapper: P2PBootstrapper;
    let mockEvents: jest.Mocked<Events>;
    let mockPlugin: jest.Mocked<Plugin>;
    let mockApp: jest.Mocked<App>;
    let mockSettings: P2PSettings;

    beforeEach(() => {
        jest.clearAllMocks();
        mockEvents = new Events() as jest.Mocked<Events>;
        mockPlugin = {} as any;
        mockApp = {} as any;
        mockSettings = {
            enableWebRtcSync: true,
            enableMqttDiscovery: false,
            enableLocalSync: false,
            secretKey: 'test-key',
            mailboxBackend: 'none',
            enableS3Sync: false
        } as any;

        // Ensure state tracker works correctly even if we don't mock it
        bootstrapper = new P2PBootstrapper(mockEvents);
    });

    afterEach(async () => {
        await bootstrapper.destroy();
    });

    it('should complete boot even if WebRTC adapter fails to connect', async () => {
        const mockAdapter = {
            id: 'webrtc',
            connect: jest.fn().mockRejectedValue(new Error('FIREBASE FATAL ERROR: Cannot parse Firebase url')),
            disconnect: jest.fn(),
            destroy: jest.fn()
        };

        // Inject failing adapter
        (bootstrapper.networkManager.getAdapter as jest.Mock).mockReturnValue(mockAdapter);

        // Run boot
        await bootstrapper.boot(mockPlugin, mockApp, mockSettings, mockEvents);

        // System should reach READY state despite the error
        expect(bootstrapper.getStateTracker().getState()).toBe(SystemState.READY);
    });
});
