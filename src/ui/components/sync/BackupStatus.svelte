<script lang="ts">
  import { syncStatus } from "../../loroStore";
  import {
    formatRelativeAge,
    formatStorageUsage,
    isStorageWarning,
  } from "../../../adapters/obsidian/status-bar";
  import type { SyncHaltedReason } from "../../../core/sync/diagnostics";

  function formatHaltedMessage(reason: SyncHaltedReason): string {
    if (reason === "removed") {
      return "You were removed from this vault.";
    }
    return "Bucket access denied. Update your bucket credentials or scan a re-link code.";
  }

  $: status = $syncStatus;
  $: storage = status.storage ?? null;
  $: storageWarning = isStorageWarning(storage);
  $: lastOwnerSnapshotAt = status.lastOwnerSnapshotAt ?? null;
</script>

<div class="p2p-backup-status">
  <h3 class="p2p-section-heading">Backup Status</h3>

  {#if status.syncHaltedReason}
    <div class="p2p-status-banner is-error">
      <strong>Sync halted:</strong> {formatHaltedMessage(status.syncHaltedReason)}
    </div>
  {/if}

  {#if status.readOnlyReason}
    <div class="p2p-status-banner is-warning">
      <strong>Read-only mode:</strong> {status.readOnlyReason}
    </div>
  {/if}

  {#if status.lastError}
    <div class="p2p-status-banner is-error">
      <strong>Last error:</strong> {status.lastError}
    </div>
  {/if}

  <div class="p2p-status-grid">
    <div class="p2p-status-row">
      <span class="p2p-status-label">Pending changes</span>
      <span class="p2p-status-value">{status.pending}</span>
    </div>
    <div class="p2p-status-row">
      <span class="p2p-status-label">Last backup</span>
      <span class="p2p-status-value">
        {#if status.lastConfirmedUploadAt !== null}
          {formatRelativeAge(status.lastConfirmedUploadAt)}
        {:else}
          Not yet backed up
        {/if}
      </span>
    </div>
    <div class="p2p-status-row">
      <span class="p2p-status-label">Last poll</span>
      <span class="p2p-status-value">
        {#if status.lastPollAt !== null}
          {formatRelativeAge(status.lastPollAt)}
        {:else}
          Never
        {/if}
      </span>
    </div>
    {#if lastOwnerSnapshotAt !== null}
      <div class="p2p-status-row">
        <span class="p2p-status-label">Last owner snapshot</span>
        <span class="p2p-status-value">{formatRelativeAge(lastOwnerSnapshotAt)}</span>
      </div>
    {/if}
    {#if storage !== null}
      <div
        class="p2p-status-row"
        class:is-warning={storageWarning}
        title={`Measured ${formatRelativeAge(storage.at)}`}
      >
        <span class="p2p-status-label">Storage</span>
        <span class="p2p-status-value" class:is-warning={storageWarning}>
          {formatStorageUsage(storage)}
        </span>
      </div>
    {/if}
  </div>
</div>

<style>
  .p2p-backup-status {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .p2p-section-heading {
    margin: 0;
    font-size: var(--font-ui-medium);
    color: var(--text-normal);
  }
  .p2p-status-banner {
    padding: 8px 10px;
    border-radius: 6px;
    font-size: var(--font-ui-small);
  }
  .p2p-status-banner.is-warning {
    background-color: var(--background-modifier-error-hover, rgba(255, 180, 0, 0.15));
    color: var(--text-warning, var(--text-normal));
  }
  .p2p-status-banner.is-error {
    background-color: var(--background-modifier-error, rgba(255, 80, 80, 0.15));
    color: var(--text-error);
  }
  .p2p-status-grid {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border-radius: 6px;
    background-color: var(--background-secondary);
    font-size: var(--font-ui-small);
  }
  .p2p-status-row {
    display: flex;
    justify-content: space-between;
    gap: 8px;
  }
  .p2p-status-label {
    color: var(--text-muted);
  }
  .p2p-status-value {
    color: var(--text-normal);
    font-weight: 500;
  }
  .p2p-status-row.is-warning {
    padding: 4px 6px;
    margin: 0 -6px;
    border-radius: 4px;
    background-color: var(--background-modifier-error-hover, rgba(255, 180, 0, 0.15));
  }
  .p2p-status-row.is-warning .p2p-status-label,
  .p2p-status-value.is-warning {
    color: var(--text-warning, var(--text-normal));
  }
</style>
