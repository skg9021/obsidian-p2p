<script lang="ts">
  import { quarantineEntries } from "../../loroStore";
  import type {
    QuarantineDisplayEntry,
    QuarantineDisplayReason,
  } from "../../../core/sync/diagnostics";

  export let onRetry: (() => void | Promise<void>) | undefined = undefined;

  const REASON_LABELS: Record<QuarantineDisplayReason, string> = {
    "unknown-device": "not a member yet",
    removed: "device was removed",
    "foreign-peer": "unrecognized author",
    "bad-signature": "invalid signature or corrupted data",
    "no-key": "missing encryption key",
  };

  interface QuarantineGroup {
    deviceId: string;
    count: number;
    reasons: string[];
    earliestSeenAt: number;
  }

  let retrying = false;

  function formatDeviceId(deviceId: string): string {
    const upper = deviceId.toUpperCase();
    return upper.length > 4 ? `${upper.slice(0, 4)}…` : upper;
  }

  function formatReason(reason: QuarantineDisplayReason): string {
    return REASON_LABELS[reason] ?? reason;
  }

  function groupByDevice(entries: QuarantineDisplayEntry[]): QuarantineGroup[] {
    const byDevice = new Map<string, QuarantineGroup>();
    for (const entry of entries) {
      const label = formatReason(entry.reason);
      const existing = byDevice.get(entry.deviceId);
      if (existing) {
        existing.count += 1;
        if (!existing.reasons.includes(label)) {
          existing.reasons.push(label);
        }
        if (entry.firstSeenAt < existing.earliestSeenAt) {
          existing.earliestSeenAt = entry.firstSeenAt;
        }
      } else {
        byDevice.set(entry.deviceId, {
          deviceId: entry.deviceId,
          count: 1,
          reasons: [label],
          earliestSeenAt: entry.firstSeenAt,
        });
      }
    }
    return Array.from(byDevice.values()).sort(
      (a, b) => a.earliestSeenAt - b.earliestSeenAt || a.deviceId.localeCompare(b.deviceId),
    );
  }

  async function handleRetry() {
    if (!onRetry || retrying) return;
    retrying = true;
    try {
      await onRetry();
    } finally {
      retrying = false;
    }
  }

  $: groups = groupByDevice($quarantineEntries);
</script>

{#if groups.length > 0}
  <div class="p2p-quarantine">
    <div class="p2p-quarantine-header">
      <h4 class="p2p-quarantine-heading">Held back</h4>
      <button
        type="button"
        class="p2p-quarantine-retry"
        disabled={retrying || !onRetry}
        on:click={handleRetry}
      >
        {retrying ? "Retrying..." : "Retry"}
      </button>
    </div>
    <ul class="p2p-quarantine-list">
      {#each groups as group (group.deviceId)}
        <li class="p2p-quarantine-item" title={`Device ${group.deviceId}`}>
          Held back: {group.count} {group.count === 1 ? "change" : "changes"} from device {formatDeviceId(group.deviceId)} ({group.reasons.join(", ")})
        </li>
      {/each}
    </ul>
  </div>
{/if}

<style>
  .p2p-quarantine {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 10px;
    border-radius: 6px;
    font-size: var(--font-ui-small);
    background-color: var(--background-modifier-error-hover, rgba(255, 180, 0, 0.15));
    color: var(--text-warning, var(--text-normal));
  }
  .p2p-quarantine-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .p2p-quarantine-heading {
    margin: 0;
    font-size: var(--font-ui-small);
    font-weight: 600;
  }
  .p2p-quarantine-list {
    margin: 0;
    padding-left: 18px;
  }
  .p2p-quarantine-item + .p2p-quarantine-item {
    margin-top: 4px;
  }
</style>
