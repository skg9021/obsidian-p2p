import { logger } from '../core/engine/logger.service';

/**
 * Generic Least Recently Used (LRU) Cache with eviction callback.
 * Used for bounding RAM usage of active LoroDocuments.
 */
export class LruCache<T> {
    private cache: Map<string, T> = new Map();
    private queue: string[] = [];

    constructor(
        private options: {
            maxSize: number;
            onEvict: (id: string, item: T) => void | Promise<void>;
        }
    ) {}

    get(id: string): T | undefined {
        const item = this.cache.get(id);
        if (item) {
            this.updateUsage(id);
        }
        return item;
    }

    put(id: string, item: T): void {
        this.cache.set(id, item);
        this.updateUsage(id);
        this.evictIfNecessary();
    }

    private updateUsage(id: string): void {
        this.queue = this.queue.filter(existingId => existingId !== id);
        this.queue.push(id);
    }

    private evictIfNecessary(): void {
        while (this.queue.length > this.options.maxSize) {
            const victimId = this.queue.shift();
            if (victimId) {
                const item = this.cache.get(victimId);
                if (item) {
                    logger.debug(`[LRU] Evicting ${victimId}`);
                    this.options.onEvict(victimId, item);
                    this.cache.delete(victimId);
                }
            }
        }
    }

    remove(id: string): T | undefined {
        const item = this.cache.get(id);
        if (item) {
            this.cache.delete(id);
            this.queue = this.queue.filter(existingId => existingId !== id);
        }
        return item;
    }

    clear(): void {
        this.cache.clear();
        this.queue = [];
    }

    forEach(callback: (item: T, id: string) => void): void {
        this.cache.forEach(callback);
    }

    get size(): number {
        return this.cache.size;
    }
}
