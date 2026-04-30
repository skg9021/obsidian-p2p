export class GreedyBatcher<T> {
    private pendingBatch: T[] = [];
    private timeout: NodeJS.Timeout | null = null;

    constructor(
        private onFlush: (batch: T[]) => void,
        private batchTimeMs: number = 300
    ) {}

    push(item: T): void {
        if (this.timeout === null) {
            // First item in the window - emit immediately
            this.onFlush([item]);
            // Start the window for subsequent items
            this.timeout = setTimeout(() => {
                this.flush();
            }, this.batchTimeMs);
        } else {
            // Subsequent item - collect it
            this.pendingBatch.push(item);
        }
    }

    private flush(): void {
        if (this.pendingBatch.length > 0) {
            this.onFlush(this.pendingBatch);
            this.pendingBatch = [];
        }
        this.timeout = null;
    }

    dispose(): void {
        if (this.timeout) {
            clearTimeout(this.timeout);
            this.timeout = null;
        }
        this.pendingBatch = [];
    }
}
