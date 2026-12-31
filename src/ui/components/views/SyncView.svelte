<script lang="ts">
  import { Notice } from "obsidian";
  import BackupStatus from "../sync/BackupStatus.svelte";
  import DownloadQueue from "../sync/DownloadQueue.svelte";
  import Quarantine from "../sync/Quarantine.svelte";
  import { quarantineEntries, syncWarnings } from "../../loroStore";
  import type { SyncWarning } from "../../../core/sync/diagnostics";
  import type P2PSyncPlugin from "../../../main";

  const GITHUB_DOCS_BASE_URL = "https://github.com/skg9021/obsidian-p2p/blob/main/";
  const RESTORE_GUIDE_PATH = "docs/help/restore-hidden-file.md";

  export let plugin: P2PSyncPlugin;

  let busy = false;
  let compacting = false;
  let bucketWarnings: string[] = [];

  function resolveHelpUrl(warning: SyncWarning): string | null {
    if (warning.helpPath) {
      if (warning.helpPath.startsWith("https://")) {
        return warning.helpPath;
      }
      const cleanPath = warning.helpPath.replace(/^\/+/, "");
      if (cleanPath && !cleanPath.includes("..")) {
        return `${GITHUB_DOCS_BASE_URL}${cleanPath}`;
      }
    }
    if (warning.kind === "missing-update" || warning.kind === "overwritten-update") {
      return `${GITHUB_DOCS_BASE_URL}${RESTORE_GUIDE_PATH}`;
    }
    return null;
  }

  function openHelpUrl(url: string) {
    window.open(url, "_blank", "noopener,noreferrer");
  }

  async function handleRetryQuarantine() {
    const core = plugin.getSyncCore() as
      | (NonNullable<ReturnType<P2PSyncPlugin["getSyncCore"]>> & {
          retryQuarantine?: () => Promise<unknown>;
        })
      | null;
    if (!core) {
      new Notice("Configure bucket settings before retrying.");
      return;
    }
    try {
      if (typeof core.retryQuarantine === "function") {
        await core.retryQuarantine();
      } else {
        await core.pollNow();
      }
      new Notice("Re-checked held-back changes.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Retry failed: ${msg}`);
    }
  }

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
        new Notice(`Compacted ${res.compactedDocIds.length} doc(s).`);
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
      bucketWarnings = res.warnings;
      const warningSuffix =
        res.warnings.length > 0 ? `\nWarnings:\n- ${res.warnings.join("\n- ")}` : "";
      const lifecycleText =
        res.metadata.hiddenVersionDays !== null
          ? `${res.metadata.lifecycle} (${res.metadata.hiddenVersionDays}d)`
          : res.metadata.lifecycle;
      const noticeTimeout = res.warnings.length > 0 ? 10000 : undefined;
      if (res.ok) {
        new Notice(
          `Bucket OK (vault.json: ${res.vaultJson}, versioning: ${res.metadata.versioning}, lifecycle: ${lifecycleText})${warningSuffix}`,
          noticeTimeout,
        );
      } else {
        new Notice(`Bucket check failed: ${res.errors.join("; ")}${warningSuffix}`, noticeTimeout);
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

  {#if $quarantineEntries.length > 0}
    <Quarantine onRetry={handleRetryQuarantine} />
  {/if}

  {#if $syncWarnings.length > 0}
    <div class="p2p-sync-warnings">
      <strong>Sync warnings</strong>
      <ul>
        {#each $syncWarnings as warning (warning.id)}
          {@const helpUrl = resolveHelpUrl(warning)}
          <li title={warning.key ?? undefined}>
            <span>{warning.message}</span>
            {#if helpUrl}
              {" "}
              <a
                href={helpUrl}
                class="p2p-warning-help-link"
                on:click|preventDefault={() => openHelpUrl(helpUrl)}
              >
                How to restore
              </a>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}

  {#if bucketWarnings.length > 0}
    <div class="p2p-bucket-warnings">
      <strong>Bucket warnings</strong>
      <ul>
        {#each bucketWarnings as warning}
          <li>{warning}</li>
        {/each}
      </ul>
    </div>
  {/if}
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

  .p2p-sync-warnings,
  .p2p-bucket-warnings {
    padding: 8px 10px;
    border-radius: 6px;
    font-size: var(--font-ui-small);
    background-color: var(--background-modifier-error-hover, rgba(255, 180, 0, 0.15));
    color: var(--text-warning, var(--text-normal));
  }

  .p2p-sync-warnings ul,
  .p2p-bucket-warnings ul {
    margin: 4px 0 0;
    padding-left: 18px;
  }

  .p2p-warning-help-link {
    color: var(--text-accent);
    text-decoration: underline;
    cursor: pointer;
  }
</style>
