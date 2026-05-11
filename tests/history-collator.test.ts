import { HistoryCollator } from '../src/core/engine/history-collator';
import { HistoryItem } from '../src/ui/loroStore';

describe('HistoryCollator', () => {
    const peer1 = 'peer-1';
    const peer2 = 'peer-2';
    
    const createItem = (peerId: string, timestamp: number, message: string = 'Edit'): HistoryItem => ({
        peerId,
        peerName: `User ${peerId}`,
        timestamp,
        message,
        lamport: 0,
        frontiers: [],
        deps: []
    });

    it('should return empty array for empty input', () => {
        expect(HistoryCollator.collate([])).toEqual([]);
    });

    it('should group items into sessions within 10 minute active window', () => {
        const now = Date.now();
        const items = [
            createItem(peer1, now),
            createItem(peer1, now - 1 * 60 * 1000), // 1 min ago (within 2 min idle)
            createItem(peer1, now - 15 * 60 * 1000), // 15 mins ago (should be separate)
        ];

        const collated = HistoryCollator.collate(items);
        expect(collated.length).toBe(2);
        expect(collated[0].nestedEdits.length).toBe(2);
        expect(collated[1].nestedEdits.length).toBe(1);
    });

    it('should group different actors into the same session if timing overlaps', () => {
        const now = Date.now();
        const items = [
            createItem(peer1, now),
            createItem(peer2, now - 1 * 60 * 1000), // 1 min ago
        ];

        const collated = HistoryCollator.collate(items);
        expect(collated.length).toBe(1);
        expect(collated[0].editors.length).toBe(2);
        expect(collated[0].editors.some(e => e.id === peer1)).toBe(true);
        expect(collated[0].editors.some(e => e.id === peer2)).toBe(true);
    });

    it('should split sessions if there is an idle gap of > 2 minutes', () => {
        const now = Date.now();
        const items = [
            createItem(peer1, now),
            createItem(peer1, now - 3 * 60 * 1000), // 3 min ago (idle gap > 2 mins)
        ];

        const collated = HistoryCollator.collate(items);
        expect(collated.length).toBe(2);
    });

    it('should generate consistent colors and initials', () => {
        const item = createItem(peer1, Date.now());
        const collated = HistoryCollator.collate([item]);
        
        const editor = collated[0].editors[0];
        expect(editor.initials).toBe('U1'); // From "User peer-1"
        expect(editor.color).toBeDefined();
        expect(editor.color.startsWith('#')).toBe(true);
    });
});
