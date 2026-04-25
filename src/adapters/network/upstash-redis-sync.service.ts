import { MailboxBackend, MailboxDelta } from '../../core/interfaces/mailbox-backend.interface';
import { RedisTransport } from './redis-transport';
import { SecurityService } from '../../security';
import { logger } from '../../core/engine/logger.service';

/**
 * Generic Redis Streams adapter for the MailboxBackend interface.
 *
 * This service is transport-agnostic — it accepts any `RedisTransport`
 * implementation (Upstash REST, TCP via ioredis, etc.) and uses standard
 * Redis Stream commands (XADD, XRANGE, XTRIM, DEL) to store and retrieve
 * batched CRDT deltas.
 *
 * Redis Stream key: `vault:{vaultHash}:crdt_updates`
 */
export class RedisSyncService implements MailboxBackend {
    private streamKey: string | null = null;

    constructor(
        private transport: RedisTransport,
        private secretKey: string,
        private securityService: SecurityService
    ) {}

    async initialize(): Promise<void> {
        const roomHash = await this.securityService.hashString(this.secretKey);
        this.streamKey = `vault:${roomHash.substring(0, 16)}:crdt_updates`;
        logger.info(`[RedisSync] Initialized with stream key: ${this.streamKey}`);
    }

    async pushDelta(delta: string, peerId: string): Promise<void> {
        if (!this.streamKey) return;

        try {
            await this.transport.execute(['XADD', this.streamKey, '*', 'peer', peerId, 'delta', delta]);
            logger.debug(`[RedisSync] Pushed delta (${delta.length} chars) from peer ${peerId}`);
        } catch (error) {
            logger.error('[RedisSync] Failed to push delta:', error);
        }
    }

    async pullDeltas(sinceId: string | null): Promise<MailboxDelta[]> {
        if (!this.streamKey) return [];

        try {
            const startId = sinceId ? this.incrementId(sinceId) : '-';
            const result = await this.transport.execute(['XRANGE', this.streamKey, startId, '+', 'COUNT', '1000']);

            if (!Array.isArray(result)) return [];

            return result.map((entry: any) => {
                const [id, fields] = entry;
                const fieldMap = this.parseFields(fields);
                return {
                    id,
                    delta: fieldMap['delta'] || '',
                    peerId: fieldMap['peer'] || 'unknown',
                };
            });
        } catch (error) {
            logger.error('[RedisSync] Failed to pull deltas:', error);
            return [];
        }
    }

    async purge(upToId: string | null): Promise<void> {
        if (!this.streamKey) return;

        try {
            if (upToId) {
                await this.transport.execute(['XTRIM', this.streamKey, 'MINID', upToId]);
                logger.info(`[RedisSync] Purged stream entries older than ${upToId}`);
            } else {
                await this.transport.execute(['DEL', this.streamKey]);
                logger.info('[RedisSync] Purged entire stream');
            }
        } catch (error) {
            logger.error('[RedisSync] Failed to purge:', error);
        }
    }

    async testConnection(): Promise<boolean> {
        try {
            // PING the Redis server
            const result = await this.transport.execute(['PING']);
            if (result === 'PONG') {
                return true;
            }
            throw new Error(`Unexpected response: ${result}`);
        } catch (error: any) {
            throw new Error(`Redis connection failed: ${error.message}`);
        }
    }

    destroy(): void {
        this.transport.destroy();
        this.streamKey = null;
    }

    // ─── Private Helpers ─────────────────────────────────────────

    /**
     * Increment a Redis Stream ID by 1 in the sequence part.
     * e.g., "1681234567890-0" -> "1681234567890-1"
     */
    private incrementId(id: string): string {
        const parts = id.split('-');
        if (parts.length === 2) {
            const seq = parseInt(parts[1], 10);
            return `${parts[0]}-${seq + 1}`;
        }
        return id;
    }

    /**
     * Parse Redis Stream field array [field1, value1, field2, value2, ...]
     * into a key-value map.
     */
    private parseFields(fields: string[]): Record<string, string> {
        const map: Record<string, string> = {};
        for (let i = 0; i < fields.length; i += 2) {
            map[fields[i]] = fields[i + 1];
        }
        return map;
    }
}
