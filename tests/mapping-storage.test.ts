import { IndexedDBStorageProvider } from '../src/adapters/storage/indexed-db.provider';
import 'fake-indexeddb/auto';

describe('IndexedDBStorageProvider - IMappingStorage', () => {
    let provider: IndexedDBStorageProvider;

    beforeEach(async () => {
        provider = new IndexedDBStorageProvider('test-db-' + Math.random());
        await provider.initialize();
    });

    afterEach(async () => {
        await provider.destroy();
    });

    it('should store and retrieve mappings', async () => {
        await provider.putMapping('test/path.md', 'node-123');
        const nodeId = await provider.getMapping('test/path.md');
        expect(nodeId).toBe('node-123');
    });

    it('should return undefined for non-existent mappings', async () => {
        const nodeId = await provider.getMapping('non/existent.md');
        expect(nodeId).toBeUndefined();
    });

    it('should delete mappings', async () => {
        await provider.putMapping('test/path.md', 'node-123');
        await provider.deleteMapping('test/path.md');
        const nodeId = await provider.getMapping('test/path.md');
        expect(nodeId).toBeUndefined();
    });

    it('should retrieve all mappings', async () => {
        await provider.putMapping('path1.md', 'id1');
        await provider.putMapping('path2.md', 'id2');

        const all = await provider.getAllMappings();
        expect(all.size).toBe(2);
        expect(all.get('path1.md')).toBe('id1');
        expect(all.get('path2.md')).toBe('id2');
    });

    it('should overwrite existing mappings', async () => {
        await provider.putMapping('path.md', 'id1');
        await provider.putMapping('path.md', 'id2');
        const nodeId = await provider.getMapping('path.md');
        expect(nodeId).toBe('id2');
    });
});
