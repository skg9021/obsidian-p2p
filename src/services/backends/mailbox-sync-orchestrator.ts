import * as Y from 'yjs';
import { MailboxBackend } from './mailbox-backend.interface';
import { logger } from '../logger.service';

/**
 * Orchestrates batched push/pull between a Y.Doc and a MailboxBackend.
 *
 * Instead of pushing every individual Y.Doc update immediately, this service:
 * 1. Accumulates updates in a buffer
 * 2. Flushes the merged buffer as a single delta every `flushIntervalMs` (default: 60s)
 * 3. On boot, performs a single pull to catch up on missed deltas
 * 4. Applies rolling trim when S3 is disabled (Mailbox-only limited mode)
 *
 * Design Pattern: Mediator — coordinates interaction between Y.Doc and MailboxBackend
 * without either knowing about the other's batching strategy.
 */
export class MailboxSyncOrchestrator {
    private updateBuffer: Uint8Array[] = [];
    private flushTimer: ReturnType<typeof setInterval> | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private maxDelayTimer: ReturnType<typeof setTimeout> | null = null;
    private updateHandler: ((update: Uint8Array, origin: any) => void) | null = null;
    private lastCursorKey: string;
    private lastTrimCheck: number = 0;

    /** Rolling trim threshold in bytes (default: 50MB) */
    private readonly trimThresholdBytes: number;
    private readonly TRIM_CHECK_INTERVAL = 3600_000; // 1 hour

    constructor(
        private backend: MailboxBackend,
        private ydoc: Y.Doc,
        private peerId: string,
        private options: {
            /** Flush interval in ms (default: 60000 = 60s) */
            flushIntervalMs?: number;
            /** Idle timeout in ms — flush if no updates for this duration (default: 5000 = 5s) */
            idleTimeoutMs?: number;
            /** Unique key for localStorage cursor (e.g., based on secret key) */
            cursorKey: string;
            /** Whether S3 is enabled — affects rolling trim behavior */
            s3Enabled: boolean;
            /** Max mailbox size before rolling trim (default: 50MB). Only applies when S3 is OFF. */
            trimThresholdBytes?: number;
            /** Whether this peer is currently the leader (checked dynamically) */
            isLeader: () => boolean;
        }
    ) {
        this.lastCursorKey = options.cursorKey;
        this.trimThresholdBytes = options.trimThresholdBytes ?? 50 * 1024 * 1024; // 50MB
    }

    /**
     * Start listening to Y.Doc updates and begin the periodic flush timer.
     */
    start(): void {
        const flushMs = this.options.flushIntervalMs ?? 60_000;
        const idleMs = this.options.idleTimeoutMs ?? 5_000;

        // Listen for local Y.Doc updates (skip remote origins)
        this.updateHandler = (update: Uint8Array, origin: any) => {
            if (origin === 'mailbox-catchup' || origin === 'firebase' || origin === 's3-bootstrap') return;

            this.updateBuffer.push(update);

            // 1. Idle timer — flush after `idleMs` of inactivity
            if (this.idleTimer) clearTimeout(this.idleTimer);
            this.idleTimer = setTimeout(() => this.flush(), idleMs);

            // 2. Max delay timer — ensure we flush at least every `flushMs` during continuous activity
            if (!this.maxDelayTimer) {
                this.maxDelayTimer = setTimeout(() => this.flush(), flushMs);
            }
        };
        this.ydoc.on('update', this.updateHandler);

        logger.info(`[MailboxOrchestrator] Started (max delay ${flushMs / 1000}s, idle timeout ${idleMs / 1000}s)`);
    }

    /**
     * Boot catch-up: pull missed deltas from the backend and apply them.
     */
    async catchup(): Promise<void> {
        const lastSyncId = localStorage.getItem(this.lastCursorKey);

        try {
            logger.info(`[MailboxOrchestrator] Catch-up starting (cursor: ${lastSyncId || 'none'})`);
            const deltas = await this.backend.pullDeltas(lastSyncId);

            if (deltas.length === 0) {
                logger.info('[MailboxOrchestrator] Catch-up: no new deltas');
                return;
            }

            this.ydoc.transact(() => {
                for (const d of deltas) {
                    try {
                        const binary = Uint8Array.from(atob(d.delta), c => c.charCodeAt(0));
                        Y.applyUpdate(this.ydoc, binary, 'mailbox-catchup');
                    } catch (e) {
                        logger.error(`[MailboxOrchestrator] Failed to apply delta ${d.id}:`, e);
                    }
                }
            }, 'mailbox-catchup');

            const lastId = deltas[deltas.length - 1].id;
            localStorage.setItem(this.lastCursorKey, lastId);

            logger.info(`[MailboxOrchestrator] Catch-up complete: ${deltas.length} deltas applied (cursor: ${lastId})`);
        } catch (error) {
            logger.error('[MailboxOrchestrator] Catch-up failed:', error);
        }
    }

    /**
     * Flush the accumulated update buffer to the backend as a single merged delta.
     */
    async flush(): Promise<void> {
        // Clear all timers whenever a flush is triggered (reactive or periodic)
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        if (this.maxDelayTimer) {
            clearTimeout(this.maxDelayTimer);
            this.maxDelayTimer = null;
        }

        if (this.updateBuffer.length === 0) return;

        // Merge all buffered updates into one
        const merged = Y.mergeUpdates(this.updateBuffer);
        this.updateBuffer = [];

        // Base64 encode
        let binaryString = '';
        for (let i = 0; i < merged.length; i++) {
            binaryString += String.fromCharCode(merged[i]);
        }
        const base64 = btoa(binaryString);

        try {
            await this.backend.pushDelta(base64, this.peerId);
            logger.debug(`[MailboxOrchestrator] Flushed ${merged.length} bytes as single delta`);

            // Rolling trim check (only when S3 is off and this peer is leader)
            // Throttled: Only check once per hour to avoid expensive pullDeltas(null)
            const shouldCheckTrim = !this.options.s3Enabled &&
                this.options.isLeader() &&
                (Date.now() - this.lastTrimCheck > this.TRIM_CHECK_INTERVAL);

            if (shouldCheckTrim) {
                await this.checkRollingTrim();
            }
        } catch (error) {
            // Re-buffer the merged update on failure so it's retried next flush
            this.updateBuffer.push(merged);
            logger.error('[MailboxOrchestrator] Flush failed, will retry:', error);
        }
    }

    /**
     * Rolling trim for Mailbox-only mode (S3 OFF).
     * When accumulated stream data exceeds the threshold, trim the oldest 50%.
     */
    private async checkRollingTrim(): Promise<void> {
        this.lastTrimCheck = Date.now();
        try {
            // Pull all entries to estimate size
            const allDeltas = await this.backend.pullDeltas(null);
            if (allDeltas.length === 0) return;

            // Estimate total size (base64 chars ≈ bytes for estimation)
            const totalSize = allDeltas.reduce((sum, d) => sum + d.delta.length, 0);

            if (totalSize > this.trimThresholdBytes) {
                // Trim oldest 50%
                const midpoint = Math.floor(allDeltas.length / 2);
                const trimUpToId = allDeltas[midpoint].id;
                await this.backend.purge(trimUpToId);
                logger.warn(`[MailboxOrchestrator] Rolling trim: ${totalSize} bytes exceeded ${this.trimThresholdBytes} threshold. Trimmed ${midpoint} entries.`);
            }
        } catch (error) {
            logger.error('[MailboxOrchestrator] Rolling trim check failed:', error);
        }
    }

    /**
     * Force flush and stop all timers/listeners.
     */
    async destroy(): Promise<void> {
        // Final flush before shutdown
        await this.flush();

        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        if (this.maxDelayTimer) {
            clearTimeout(this.maxDelayTimer);
            this.maxDelayTimer = null;
        }
        if (this.updateHandler) {
            this.ydoc.off('update', this.updateHandler);
            this.updateHandler = null;
        }

        logger.info('[MailboxOrchestrator] Destroyed');
    }
}
