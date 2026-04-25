import { LoroDoc } from 'loro-crdt';
import { MailboxBackend } from '../../core/interfaces/mailbox-backend.interface';
import { logger } from '../../core/engine/logger.service';

/**
 * Orchestrates batched push/pull between a LoroDoc and a MailboxBackend.
 *
 * Instead of pushing every individual Loro update immediately, this service:
 * 1. Tracks frontiers of last successful flush
 * 2. Flushes the delta since last frontiers every `flushIntervalMs` (default: 60s)
 * 3. On boot, performs a single pull to catch up on missed deltas
 */
export class MailboxSyncOrchestrator {
    private flushTimer: ReturnType<typeof setInterval> | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private maxDelayTimer: ReturnType<typeof setTimeout> | null = null;
    private lastCursorKey: string;
    private lastTrimCheck: number = 0;
    
    /** Frontiers of the document at the time of the last successful flush */
    private lastFlushedFrontiers: any = null;
    private hasPendingUpdates: boolean = false;

    /** Rolling trim threshold in bytes (default: 50MB) */
    private readonly trimThresholdBytes: number;
    private readonly TRIM_CHECK_INTERVAL = 3600_000; // 1 hour

    constructor(
        private backend: MailboxBackend,
        private doc: LoroDoc,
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
     * Start listening to Loro updates and begin the periodic flush timer.
     */
    start(): void {
        const flushMs = this.options.flushIntervalMs ?? 60_000;
        const idleMs = this.options.idleTimeoutMs ?? 5_000;

        // Initialize lastFlushedFrontiers with current state
        this.lastFlushedFrontiers = this.doc.frontiers();

        // Listen for local Loro updates
        this.doc.subscribe(event => {
            if (event.by === 'local') {
                this.hasPendingUpdates = true;

                // 1. Idle timer — flush after `idleMs` of inactivity
                if (this.idleTimer) clearTimeout(this.idleTimer);
                this.idleTimer = setTimeout(() => this.flush(), idleMs);

                // 2. Max delay timer — ensure we flush at least every `flushMs` during continuous activity
                if (!this.maxDelayTimer) {
                    this.maxDelayTimer = setTimeout(() => this.flush(), flushMs);
                }
            }
        });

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

            for (const d of deltas) {
                try {
                    const binary = Uint8Array.from(atob(d.delta), c => c.charCodeAt(0));
                    this.doc.import(binary);
                } catch (e) {
                    logger.error(`[MailboxOrchestrator] Failed to apply delta ${d.id}:`, e);
                }
            }

            const lastId = deltas[deltas.length - 1].id;
            localStorage.setItem(this.lastCursorKey, lastId);
            
            // Sync our flush pointer to what we just caught up to
            this.lastFlushedFrontiers = this.doc.frontiers();

            logger.info(`[MailboxOrchestrator] Catch-up complete: ${deltas.length} deltas applied (cursor: ${lastId})`);
        } catch (error) {
            logger.error('[MailboxOrchestrator] Catch-up failed:', error);
        }
    }

    /**
     * Flush the accumulated delta to the backend.
     */
    async flush(): Promise<void> {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        if (this.maxDelayTimer) {
            clearTimeout(this.maxDelayTimer);
            this.maxDelayTimer = null;
        }

        if (!this.hasPendingUpdates) return;

        // Export the delta since last successful flush
        const update = this.doc.export({ mode: 'update', from: this.lastFlushedFrontiers });
        if (update.length === 0) {
            this.hasPendingUpdates = false;
            return;
        }

        // Capture current frontiers to mark as flushed IF the push succeeds
        const currentFrontiers = this.doc.frontiers();

        // Base64 encode
        let binaryString = '';
        for (let i = 0; i < update.length; i++) {
            binaryString += String.fromCharCode(update[i]);
        }
        const base64 = btoa(binaryString);

        try {
            await this.backend.pushDelta(base64, this.peerId);
            logger.debug(`[MailboxOrchestrator] Flushed ${update.length} bytes as single delta`);

            this.lastFlushedFrontiers = currentFrontiers;
            this.hasPendingUpdates = false;

            // Rolling trim check
            const shouldCheckTrim = !this.options.s3Enabled &&
                this.options.isLeader() &&
                (Date.now() - this.lastTrimCheck > this.TRIM_CHECK_INTERVAL);

            if (shouldCheckTrim) {
                await this.checkRollingTrim();
            }
        } catch (error) {
            logger.error('[MailboxOrchestrator] Flush failed, will retry:', error);
            // We don't clear hasPendingUpdates, so it will retry next time a timer fires
            // or next time a local change happens.
        }
    }

    private async checkRollingTrim(): Promise<void> {
        this.lastTrimCheck = Date.now();
        try {
            const allDeltas = await this.backend.pullDeltas(null);
            if (allDeltas.length === 0) return;

            const totalSize = allDeltas.reduce((sum, d) => sum + d.delta.length, 0);

            if (totalSize > this.trimThresholdBytes) {
                const midpoint = Math.floor(allDeltas.length / 2);
                const trimUpToId = allDeltas[midpoint].id;
                await this.backend.purge(trimUpToId);
                logger.warn(`[MailboxOrchestrator] Rolling trim: ${totalSize} bytes exceeded ${this.trimThresholdBytes} threshold. Trimmed ${midpoint} entries.`);
            }
        } catch (error) {
            logger.error('[MailboxOrchestrator] Rolling trim check failed:', error);
        }
    }

    async destroy(): Promise<void> {
        await this.flush();

        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        if (this.maxDelayTimer) {
            clearTimeout(this.maxDelayTimer);
            this.maxDelayTimer = null;
        }

        logger.info('[MailboxOrchestrator] Destroyed');
    }
}
