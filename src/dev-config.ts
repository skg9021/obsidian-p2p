/**
 * dev-config.ts
 * 
 * Internal developer configuration for the P2P plugin.
 * These values are NOT exposed in the Obsidian settings UI.
 * Modify these to tune sync behavior during development or debugging.
 */
export const DEV_CONFIG = {
  /**
   * Note Reconciliation
   */
  noteReconciliation: {
    /** Maximum time (ms) to wait for n-sync-res before falling through to overwrite behavior. */
    timeoutMs: 5000,
    /** Whether to log verbose reconciliation details. */
    verboseLogging: false,
  },

  /**
   * Sync Pipeline
   */
  syncPipeline: {
    // applyToDiskDebounceMs removed — replaced by coalescing queue (no timer)
    /** Debounce interval (ms) for registry save. */
    registrySaveDebounceMs: 5000,
  },

  /**
   * Asset Transfer
   */
  assetTransfer: {
    /** Anti-storm throttle (ms) for probe broadcasts per hash. */
    probeThrottleMs: 2000,
    /** Maximum concurrent file downloads. */
    maxConcurrentDownloads: 5,
  },

  /**
   * Network
   */
  network: {
    /** Outgoing update buffer flush threshold (bytes). */
    updateBufferFlushThresholdBytes: 50 * 1024,
    /** Default sync delta frequency (ms) for batching outgoing updates. */
    defaultSyncDeltaFrequencyMs: 1000,
    /** Greedy batcher window (ms) for real-time note pushes. */
    greedyBatcherTimeMs: 300,
    /** Periodic healing loop interval (ms) for manifest comparison. */
    healingIntervalMs: 60000,
    /** Presence heartbeat interval (ms). */
    presenceHeartbeatMs: 10000,
  },
} as const;

/** Type helper for importing specific sections. */
export type DevConfig = typeof DEV_CONFIG;
