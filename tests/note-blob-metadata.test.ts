import { App, Events } from 'obsidian';
import { DocRepository } from '../src/core/engine/doc-repository.service';
import { IndexedDBStorageProvider } from '../src/adapters/storage/indexed-db.provider';
import { P2PSettings } from '../src/settings';
import { LoroDoc } from 'loro-crdt';
import 'fake-indexeddb/auto';

// Mock crypto for subtle.digest and getRandomValues
const crypto = require('crypto');
Object.defineProperty(global, 'crypto', {
  value: {
    subtle: {
      digest: (algo: string, data: Uint8Array) => {
        return Promise.resolve(crypto.createHash('sha256').update(data).digest());
      }
    },
    getRandomValues: (arr: Uint8Array) => crypto.randomFillSync(arr)
  }
});

describe('DocRepository Metadata Persistence', () => {
    let service: DocRepository;
    let storage: IndexedDBStorageProvider;
    let app: App;
    let events: Events;
    let settings: P2PSettings;

    beforeEach(async () => {
        app = new App();
        events = new Events();
        settings = {
            maxLruNoteDocs: 10,
            enableDebugLogs: true
        } as any;
        storage = new IndexedDBStorageProvider('test-note-blob-meta-' + Math.random());
        service = new DocRepository(app, settings, events, storage);
        await service.initialize();
    });

    afterEach(async () => {
        await storage.destroy();
    });

    it('should persist metadata including versionVector when a doc is modified', async () => {
        const nodeId = 'test-node-1';
        const doc = await service.getDoc(nodeId);
        
        // Make a change to trigger save
        const text = doc.getText('text');
        text.insert(0, 'Hello P2P');
        doc.commit();
        
        // Ensure all pending saves are flushed
        await service.flushAll();
        
        // Verify metadata in storage
        const meta = await storage.getNoteMeta(nodeId);
        expect(meta).toBeDefined();
        expect(meta?.hash).toBeDefined();
        expect(meta?.frontiers).toBeDefined();
        expect(meta?.versionVector).toBeDefined();
        expect(meta?.versionVector.length).toBeGreaterThan(0);
        expect(meta?.lastModified).toBeGreaterThan(0);
        
        // Verify versionVector matches the doc
        const expectedVV = doc.version().encode();
        expect(meta?.versionVector).toEqual(expectedVV);
    });

    it('should persist metadata when replaceDoc is called', async () => {
        const nodeId = 'test-node-2';
        const doc = new LoroDoc();
        doc.getText('text').insert(0, 'Canonical Content');
        doc.commit();
        const snapshot = doc.export({ mode: 'snapshot' });
        
        await service.replaceDoc(nodeId, snapshot);
        
        const meta = await storage.getNoteMeta(nodeId);
        expect(meta).toBeDefined();
        expect(meta?.hash).toBeDefined();
        expect(meta?.versionVector).toEqual(doc.version().encode());
    });

    it('should return cached version vector from IMetadataStorage via getVV without invoking IDocStorage.load()', async () => {
        const nodeId = 'test-node-vv';
        const doc = new LoroDoc();
        doc.getText('text').insert(0, 'VV Content');
        doc.commit();
        const snapshot = doc.export({ mode: 'snapshot' });
        
        // Put doc and metadata
        await service.replaceDoc(nodeId, snapshot);
        
        // Flush all to make sure cache and debouncers are clear
        await service.flushAll();
        
        // Clear RAM cache so it relies on persistence
        await service.clearAll();
        // Wait, clearAll clears persistence too. Let's just recreate the service.
        // Actually, DocRepository has no direct `clearCache` method.
        // Let's just spy on storage.load.
        
        const loadSpy = jest.spyOn(storage, 'load');
        
        // Let's populate storage directly to avoid cache
        const newStorage = new IndexedDBStorageProvider('test-note-blob-meta-vv-' + Math.random());
        await newStorage.initialize();
        const newService = new DocRepository(app, settings, events, newStorage);
        await newService.initialize();
        
        await newStorage.putNoteMeta('test-node-3', {
            hash: 'somehash',
            frontiers: new Uint8Array([1, 2]),
            versionVector: new Uint8Array([3, 4, 5]),
            lastModified: Date.now()
        });
        
        const spyLoad = jest.spyOn(newStorage, 'load');
        const vv = await newService.getVV('test-node-3');
        
        expect(vv).toEqual(new Uint8Array([3, 4, 5]));
        expect(spyLoad).not.toHaveBeenCalled();
        
        await newStorage.destroy();
    });
});
