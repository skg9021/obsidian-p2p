/**
 * Transport-layer abstraction for executing Redis commands.
 *
 * This decouples the Redis Streams sync logic from the wire protocol,
 * allowing multiple transport implementations:
 *
 *  - UpstashRestTransport: Uses Upstash's HTTP REST API (serverless, zero deps)
 *  - Future: TcpTransport using `ioredis` for self-hosted / ElastiCache / Redis Cloud
 *
 * Design Pattern: Bridge Pattern — separates the abstraction (RedisSyncService)
 * from its implementation (transport layer).
 */
export interface RedisTransport {
    /**
     * Execute a Redis command and return the result.
     * @param args - The Redis command as an array of strings, e.g. ['XADD', 'key', '*', ...]
     * @returns The parsed result from Redis
     */
    execute(args: string[]): Promise<any>;

    /**
     * Clean up any connections or resources.
     */
    destroy(): void;
}

/**
 * Upstash REST API transport implementation.
 *
 * Sends Redis commands as JSON arrays over HTTP POST to the Upstash REST endpoint.
 * Stateless — no persistent connections, no npm dependencies.
 *
 * @see https://upstash.com/docs/redis/features/restapi
 */
export class UpstashRestTransport implements RedisTransport {
    constructor(
        private readonly url: string,
        private readonly token: string
    ) {}

    async execute(args: string[]): Promise<any> {
        const response = await fetch(this.url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${this.token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(args),
        });

        if (!response.ok) {
            const text = await response.text();
            throw new Error(`Redis REST error (${response.status}): ${text}`);
        }

        const json = await response.json();

        if (json.error) {
            throw new Error(`Redis command error: ${json.error}`);
        }

        return json.result;
    }

    destroy(): void {
        // Stateless HTTP — nothing to clean up
    }
}
