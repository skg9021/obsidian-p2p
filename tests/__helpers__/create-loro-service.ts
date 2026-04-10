import { LoroCore } from '../../src/services/loro/loro-core';
import { TreeIndexService } from '../../src/services/loro/tree-index.service';
import { ConflictResolver } from '../../src/services/loro/conflict-resolver';
import { VaultSyncService } from '../../src/services/loro/vault-sync.service';
import { PresenceService } from '../../src/services/loro/presence.service';
import { HistoryService } from '../../src/services/loro/history.service';
import { NoteReconciler } from '../../src/services/loro/note-reconciler.service';
import { LoroService } from '../../src/services/loro.service';
import { P2PSettings, DEFAULT_SETTINGS } from '../../src/settings-types';

/**
 * Creates a fully-wired LoroService instance for testing.
 * Initializes LoroCore with real loro-crdt WASM (no mocks).
 *
 * @param app Mock Obsidian App instance
 * @param settingsOverrides Partial settings to override defaults
 * @returns Initialized LoroService ready for test use
 */
export async function createTestLoroService(
    app: any,
    settingsOverrides: Partial<typeof DEFAULT_SETTINGS> = {}
): Promise<{ service: LoroService, core: LoroCore }> {
    const settings = { ...DEFAULT_SETTINGS, ...settingsOverrides };
    const events = { trigger: jest.fn(), on: jest.fn() } as any;
    const plugin = { 
        manifest: { dir: '.obsidian/plugins/test' }, 
        addStatusBarItem: () => ({ setText: () => {}, remove: () => {} }) 
    } as any;

    const core = new LoroCore();
    const loro = await import('loro-crdt');
    await core.initialize(loro);

    const index = new TreeIndexService(core, settings);
    const conflict = new ConflictResolver(core, settings);
    const mockNoteBlob = {
        getDoc: jest.fn(),
        getVV: jest.fn().mockResolvedValue(new Uint8Array()),
        computeHash: jest.fn().mockResolvedValue('mock-hash'),
        storeExternalSnapshot: jest.fn(),
        importRemoteUpdate: jest.fn(),
        getStoredSnapshot: jest.fn(),
        setMainPeerId: jest.fn(),
        initialize: jest.fn(),
        flushAll: jest.fn(),
        destroy: jest.fn(),
    } as any;
    const noteReconciler = new NoteReconciler(core, index, mockNoteBlob, events);
    const sync = new VaultSyncService(app, plugin, settings, core, index, conflict, mockNoteBlob, noteReconciler);
    const presence = new PresenceService(core);
    const history = new HistoryService(core, presence);

    const service = new LoroService(app, plugin, settings, events, core, index, sync, conflict, presence, history, noteReconciler);
    await service.initializeSubServices(loro);

    return { service, core };
}
