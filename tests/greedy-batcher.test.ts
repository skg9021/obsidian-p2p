import { GreedyBatcher } from '../src/utils/greedy-batcher';

describe('GreedyBatcher', () => {
    it('should emit the first item immediately and batch subsequent items', () => {
        jest.useFakeTimers();
        const callback = jest.fn();
        const batcher = new GreedyBatcher<string>(callback, 300);

        batcher.push('first');
        expect(callback).toHaveBeenCalledWith(['first']);
        expect(callback).toHaveBeenCalledTimes(1);

        batcher.push('second');
        batcher.push('third');

        // Subsequent items should not be emitted immediately
        expect(callback).toHaveBeenCalledTimes(1);

        // Advance time by 299ms - still shouldn't be emitted
        jest.advanceTimersByTime(299);
        expect(callback).toHaveBeenCalledTimes(1);

        // Advance time by 1ms (total 300ms) - should be emitted
        jest.advanceTimersByTime(1);
        expect(callback).toHaveBeenCalledTimes(2);
        expect(callback).toHaveBeenLastCalledWith(['second', 'third']);

        jest.useRealTimers();
    });

    it('should reset the window correctly after flush', () => {
        jest.useFakeTimers();
        const callback = jest.fn();
        const batcher = new GreedyBatcher<string>(callback, 300);

        // First window
        batcher.push('1-1');
        batcher.push('1-2');
        jest.advanceTimersByTime(300);
        expect(callback).toHaveBeenCalledTimes(2);
        expect(callback).toHaveBeenLastCalledWith(['1-2']);

        // Second window - should start fresh
        batcher.push('2-1');
        expect(callback).toHaveBeenCalledTimes(3);
        expect(callback).toHaveBeenLastCalledWith(['2-1']);

        batcher.push('2-2');
        jest.advanceTimersByTime(300);
        expect(callback).toHaveBeenCalledTimes(4);
        expect(callback).toHaveBeenLastCalledWith(['2-2']);

        jest.useRealTimers();
    });

    it('should handle rapid fire pushes correctly', () => {
        jest.useFakeTimers();
        const callback = jest.fn();
        const batcher = new GreedyBatcher<string>(callback, 300);

        for (let i = 0; i < 100; i++) {
            batcher.push(`item-${i}`);
        }

        // First item emitted immediately
        expect(callback).toHaveBeenCalledWith(['item-0']);
        expect(callback).toHaveBeenCalledTimes(1);

        // Advance 300ms
        jest.advanceTimersByTime(300);

        // Remaining 99 items emitted in one batch
        expect(callback).toHaveBeenCalledTimes(2);
        const lastCall = callback.mock.calls[1][0];
        expect(lastCall).toHaveLength(99);
        expect(lastCall[0]).toBe('item-1');
        expect(lastCall[98]).toBe('item-99');

        jest.useRealTimers();
    });

    it('should handle slow fire pushes correctly (all instant)', () => {
        jest.useFakeTimers();
        const callback = jest.fn();
        const batcher = new GreedyBatcher<string>(callback, 300);

        batcher.push('slow-1');
        expect(callback).toHaveBeenCalledWith(['slow-1']);
        expect(callback).toHaveBeenCalledTimes(1);

        jest.advanceTimersByTime(301);
        
        batcher.push('slow-2');
        expect(callback).toHaveBeenCalledWith(['slow-2']);
        expect(callback).toHaveBeenCalledTimes(2);

        jest.advanceTimersByTime(301);

        batcher.push('slow-3');
        expect(callback).toHaveBeenCalledWith(['slow-3']);
        expect(callback).toHaveBeenCalledTimes(3);

        jest.useRealTimers();
    });

    it('should not emit batched items after dispose', () => {
        jest.useFakeTimers();
        const callback = jest.fn();
        const batcher = new GreedyBatcher<string>(callback, 300);

        batcher.push('first');
        batcher.push('second');
        
        batcher.dispose();

        jest.advanceTimersByTime(300);
        
        // Only the first one was called
        expect(callback).toHaveBeenCalledTimes(1);
        expect(callback).toHaveBeenCalledWith(['first']);

        jest.useRealTimers();
    });
});
