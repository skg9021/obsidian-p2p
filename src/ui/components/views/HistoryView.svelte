<script lang="ts">
  import { loroState } from "../../loroStore";
  import HistoryViewAvatar from "./HistoryViewAvatar.svelte";
  import HistoryViewTwoLine from "./HistoryViewTwoLine.svelte";
  import { logger } from "../../../utils/logger";
  import { VIEW_TYPE_HISTORY_DIFF } from "../../views/HistoryDiffView";
  import type P2PSyncPlugin from "../../../main";

  export let plugin: P2PSyncPlugin;
  let useAvatarStyle = true;

  $: historyData = $loroState.history;
  $: historyTitle = $loroState.historyTitle;
  $: currentPath = $loroState.currentPath;
  $: currentDocId = $loroState.currentDocId;

  async function handleOpenDiff(session: {
    timestamp: number;
    frontiers?: unknown[];
    nestedEdits?: Array<{ frontiers?: unknown[] }>;
  }) {
    const historyService = plugin.getHistoryService();
    const core = plugin.getSyncCore();
    if (!historyService || !core || !currentDocId || !currentPath) {
      logger.warn("No active note history available for diff");
      return;
    }

    const frontiers = session.nestedEdits?.[0]?.frontiers || session.frontiers;
    if (!frontiers || frontiers.length === 0) {
      logger.warn("No frontiers found for session");
      return;
    }

    try {
      const historicalContent = await historyService.textAt(
        currentDocId,
        frontiers as Parameters<typeof historyService.textAt>[1],
      );
      const doc = await core.noteStore.get(currentDocId);
      const currentContent = doc.getText("text").toString();
      const fileName = plugin.app.workspace.getActiveFile()?.name || currentPath;

      const { workspace } = plugin.app;
      let leaf = workspace.getLeavesOfType(VIEW_TYPE_HISTORY_DIFF)[0];
      if (!leaf) {
        leaf = workspace.getLeaf("tab");
      }

      const versionLabel = new Date(session.timestamp).toLocaleString();

      await leaf.setViewState({
        type: VIEW_TYPE_HISTORY_DIFF,
        active: true,
        state: {
          historicalContent,
          currentContent,
          fileName,
          filePath: currentPath,
          docId: currentDocId,
          frontiers,
          versionLabel,
        },
      });

      workspace.revealLeaf(leaf);
    } catch (e) {
      logger.error("Failed to open history diff view", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
</script>

<div class="history-panel-container">
  <div class="header-actions">
    <h3 class="history-title">{historyTitle}</h3>
    <button class="mod-cta" on:click={() => (useAvatarStyle = !useAvatarStyle)}>
      Toggle Layout
    </button>
  </div>

  <div class="nav-folder-children">
    {#if historyData.length === 0}
      <p class="p2p-history-empty">No history entries for this view yet.</p>
    {:else}
      {#each historyData as sessionData (sessionData.id)}
        {#if useAvatarStyle}
          <HistoryViewAvatar session={sessionData} onOpenDiff={handleOpenDiff} />
        {:else}
          <HistoryViewTwoLine session={sessionData} onOpenDiff={handleOpenDiff} />
        {/if}
      {/each}
    {/if}
  </div>
</div>

<style>
  .header-actions {
    margin-bottom: 16px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0 12px;
  }
  .history-title {
    margin: 0;
    font-size: var(--font-ui-medium);
    color: var(--text-normal);
  }
  .p2p-history-empty {
    padding: 0 12px;
    color: var(--text-muted);
    font-size: var(--font-ui-small);
  }
</style>
