import * as Y from 'yjs';

describe('Data Conversion (Y.Doc to Uint8Array and back)', () => {

    it('should encode a Y.Doc to a Uint8Array and decode it into a new Y.Doc losslessly', () => {
        // 1. Setup Source Document
        const srcDoc = new Y.Doc();
        const srcMap = srcDoc.getMap('metadata');
        const srcText = srcDoc.getText('content');
        const srcArray = srcDoc.getArray('list');

        // Add some realistic data
        srcDoc.transact(() => {
            srcMap.set('title', 'My Obsidian Note');
            srcMap.set('tags', ['p2p', 'sync', 'yjs']);
            
            srcText.insert(0, 'Hello World!');
            srcText.insert(5, ' Beautiful'); // "Hello Beautiful World!"

            srcArray.push([1, 2, { nested: 'object' }]);
        });

        // 2. Encode to State Vector (Uint8Array)
        const stateVector = Y.encodeStateAsUpdate(srcDoc);

        // Verify it produced a valid Uint8Array blob
        expect(stateVector).toBeInstanceOf(Uint8Array);
        expect(stateVector.length).toBeGreaterThan(0);

        // 3. Decode into a blank Destination Document
        const destDoc = new Y.Doc();
        Y.applyUpdate(destDoc, stateVector);

        // 4. Verify structural and data equivalency
        const destMap = destDoc.getMap('metadata');
        const destText = destDoc.getText('content');
        const destArray = destDoc.getArray('list');

        expect(destMap.get('title')).toBe('My Obsidian Note');
        expect(destMap.get('tags')).toEqual(['p2p', 'sync', 'yjs']);
        expect(destText.toString()).toBe('Hello Beautiful World!');
        expect(destArray.toArray()).toEqual([1, 2, { nested: 'object' }]);
    });

    it('should correctly merge disconnected offline edits seamlessly', () => {
        // Shared Baseline Document (e.g., S3 Snapshot)
        const baseline = new Y.Doc();
        baseline.getText('shared').insert(0, 'Baseline Text. ');
        const baselineState = Y.encodeStateAsUpdate(baseline);

        // Peer A goes offline, boots from S3 snapshot, and types
        const docA = new Y.Doc();
        Y.applyUpdate(docA, baselineState);
        docA.getText('shared').insert(15, 'Peer A was here. ');
        const updateA = Y.encodeStateAsUpdate(docA);

        // Peer B goes offline, boots from S3 snapshot, and types
        const docB = new Y.Doc();
        Y.applyUpdate(docB, baselineState);
        docB.getText('shared').insert(15, 'Peer B says hi. ');
        const updateB = Y.encodeStateAsUpdate(docB);

        // Merge both peer's disconnected updates into a unified representation
        const mergedDoc = new Y.Doc();
        Y.applyUpdate(mergedDoc, baselineState); // 1. Apply baseline
        Y.applyUpdate(mergedDoc, updateA);       // 2. Apply A's offline edits
        Y.applyUpdate(mergedDoc, updateB);       // 3. Apply B's offline edits

        const mergedText = mergedDoc.getText('shared').toString();

        // Check that neither edit was lost (Yjs handles the CRDT structural merge)
        expect(mergedText).toContain('Baseline Text. ');
        expect(mergedText).toContain('Peer A was here. ');
        expect(mergedText).toContain('Peer B says hi. ');
    });
});
