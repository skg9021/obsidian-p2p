<script lang="ts">
  import { Notice } from "obsidian";
  import BackupStatus from "../sync/BackupStatus.svelte";
  import DownloadQueue from "../sync/DownloadQueue.svelte";
  import type P2PSyncPlugin from "../../../main";

  export let plugin: P2PSyncPlugin;

  let busy = false;
  let compacting = false;

  async function handleSyncNow() {
    const core = plugin.getSyncCore();
    if (!core) {
      new Notice("Configure bucket settings before syncing.");
      return;
    }
    busy = true;
    try {
      await core.flushNow();
      await core.pollNow();
      new Notice("Sync complete.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Sync failed: ${msg}`);
    } finally {
      busy = false;
    }
  }

  async function handleCompactNow() {
    if (busy) return;
    const core = plugin.getSyncCore();
    if (!core) {
      new Notice("Configure bucket settings before compacting.");
      return;
    }
    compacting = true;
    busy = true;
    try {
      const res = await core.compactNow();
      if (res.compacted) {
        new Notice(
          `Compacted ${res.compactedDocIds.length} doc(s), updated ${res.mirrorWrittenPaths.length} mirror file(s).`,
        );
      } else {
        new Notice(`Compaction skipped: ${res.reason ?? "unknown reason"}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Compaction failed: ${msg}`);
    } finally {
      compacting = false;
      busy = false;
    }
  }

  async function handleCheckBucket() {
    const core = plugin.getSyncCore();
    if (!core) {
      new Notice("Configure bucket settings first.");
      return;
    }
    busy = true;
    try {
      const res = await core.checkBucket();
      if (res.ok) {
        new Notice(
          `Bucket OK (vault.json: ${res.vaultJson}, versioning: ${res.metadata.versioning})`,
        );
      } else {
        new Notice(`Bucket check failed: ${res.errors.join("; ")}`);
      }
    } finally {
      busy = false;
    }
  }
</script>

<div class="p2p-nexus-view">
  <BackupStatus />
  <DownloadQueue />

  <div class="p2p-sync-actions">
    <button class="mod-cta" disabled={busy} on:click={handleSyncNow}>
      {busy && !compacting ? "Working..." : "Sync now"}
    </button>
    <button disabled={busy} on:click={handleCompactNow}>
      {compacting ? "Compacting..." : "Compact now"}
    </button>
    <button disabled={busy} on:click={handleCheckBucket}>
      Check bucket
    </button>
  </div>
</div>

<style>
  .p2p-nexus-view {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .p2p-sync-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
</style>
