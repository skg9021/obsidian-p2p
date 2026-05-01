import 'fake-indexeddb/auto';

describe('Environment Check', () => {
    it('should have indexedDB', () => {
        expect(global.indexedDB).toBeDefined();
    });
});
