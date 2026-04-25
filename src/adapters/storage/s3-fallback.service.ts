import { logger } from '../../core/engine/logger.service';

/**
 * S3FallbackManager: Manages the threshold for P2P discovery time.
 * If a file is not found via P2P within the grace period, S3 backup is invoked.
 */
export class S3FallbackManager {
    // Hash -> Timestamp when we first saw the file as missing
    private firstSeenAt: Map<string, number> = new Map();
    private readonly GRACE_PERIOD = 15000; // 15 seconds

    constructor(private isS3Enabled: boolean) {}

    public shouldFallbackToS3(hash: string): boolean {
        if (!this.isS3Enabled) return false;

        const first = this.firstSeenAt.get(hash);
        if (!first) {
            this.firstSeenAt.set(hash, Date.now());
            return false;
        }

        const elapsed = Date.now() - first;
        if (elapsed > this.GRACE_PERIOD) {
            logger.info(`[S3Fallback] WebRTC timed out for hash ${hash.substring(0,8)}. Grace period (${this.GRACE_PERIOD}ms) exceeded.`);
            return true;
        }

        return false;
    }

    public clear(hash: string) {
        this.firstSeenAt.delete(hash);
    }
}
