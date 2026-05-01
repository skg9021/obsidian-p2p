import { IndexedDBStorageProvider } from '../src/adapters/storage/indexed-db.provider';
import { NoteLocalMeta } from '../src/core/interfaces/storage';
import 'fake-indexeddb/auto';

describe('IndexedDBStorageProvider - IMetadataStorage', () => {
    let provider: IndexedDBStorageProvider;

    beforeEach(async () => {
        provider = new IndexedDBStorageProvider('test-db-meta-' + Math.random());
        await provider.initialize();
    });

    afterEach(async () => {
        await provider.destroy();
    });

    const mockMeta: NoteLocalMeta = {
        hash: 'abc123hash',
        frontiers: new Uint8Array([1, 2, 3]),
        versionVector: new Uint8Array([4, 5, 6]),
        lastModified: Date.now()
    };

    it('should store and retrieve note metadata', async () => {
        await provider.putNoteMeta('node-1', mockMeta);
        const retrieved = await provider.getNoteMeta('node-1');
        
        expect(retrieved).toBeDefined();
        expect(retrieved?.hash).toBe(mockMeta.hash);
        expect(retrieved?.frontiers).toEqual(mockMeta.frontiers);
        expect(retrieved?.versionVector).toEqual(mockMeta.versionVector);
        expect(retrieved?.lastModified).toBe(mockMeta.lastModified);
    });

    it('should return undefined for non-existent metadata', async () => {
        const retrieved = await provider.getNoteMeta('non-existent');
        expect(retrieved).toBeUndefined();
    });

    it('should delete metadata', async () => {
        await provider.putNoteMeta('node-1', mockMeta);
        await provider.deleteNoteMeta('node-1');
        const retrieved = await provider.getNoteMeta('node-1');
        expect(retrieved).toBeUndefined();
    });

    it('should retrieve all note metadata', async () => {
        const meta2: NoteLocalMeta = {
            ...mockMeta,
            hash: 'hash2'
        };
        
        await provider.putNoteMeta('node-1', mockMeta);
        await provider.putNoteMeta('node-2', meta2);

        const all = await provider.getAllNoteMeta();
        expect(all.size).toBe(2);
        expect(all.get('node-1')?.hash).toBe(mockMeta.hash);
        expect(all.get('node-2')?.hash).toBe(meta2.hash);
    });

    it('should overwrite existing metadata', async () => {
        await provider.putNoteMeta('node-1', mockMeta);
        
        const updatedMeta: NoteLocalMeta = {
            ...mockMeta,
            hash: 'updated-hash'
        };
        await provider.putNoteMeta('node-1', updatedMeta);
        
        const retrieved = await provider.getNoteMeta('node-1');
        expect(retrieved?.hash).toBe('updated-hash');
    });
});
