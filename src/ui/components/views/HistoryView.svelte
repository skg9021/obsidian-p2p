<script lang="ts">
  import { loroState } from "../../loroStore";
  import HistoryViewAvatar from "./HistoryViewAvatar.svelte";
  import HistoryViewTwoLine from "./HistoryViewTwoLine.svelte";
  import { logger } from "../../../utils/logger";
  import { VIEW_TYPE_HISTORY_DIFF } from "../../views/HistoryDiffView";

  // Svelte 4 state
  export let plugin: any;
  let useAvatarStyle = true;

  // Real data from store
  $: historyData = $loroState.history;
  $: historyTitle = $loroState.historyTitle;
  $: currentDoc = $loroState.currentDoc;
  $: currentNodeId = $loroState.currentNodeId;

  async function handleOpenDiff(session: any) {
    if (!currentDoc || !currentNodeId || !plugin) {
      logger.warn("No active document, node ID, or plugin found for diff");
      return;
    }

    const frontiers = session.nestedEdits?.[0]?.frontiers || session.frontiers;
    if (!frontiers) {
      logger.warn("No frontiers found for session", session);
      return;
    }

    try {
      const historicalContent = plugin.loroService.getContentAt(
        currentNodeId,
        frontiers,
        currentDoc
      );
      
      // Try 'text' container first (new system), then fall back to nodeId (old system)
      let currentContent = "";
      if (currentDoc) {
        // We use a fork to get the latest content without affecting the main doc's view
        const currentFork = currentDoc.fork();
        currentFork.checkoutToLatest();
        
        const textContainer = currentFork.getText('text');
        const textContent = textContainer ? textContainer.toString() : '';
        
        if (textContent.length > 0) {
          currentContent = textContent;
        } else {
          currentContent = currentFork.getText(currentNodeId).toString();
        }
        
        logger.debug(`[HistoryView] currentContent length: ${currentContent.length} for ${currentNodeId}`);
      }

      const fileName = plugin.app.workspace.getActiveFile()?.name || "Note";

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
          nodeId: currentNodeId,
          versionLabel,
        },
      });

      workspace.revealLeaf(leaf);
    } catch (e) {
      logger.error("Failed to open history diff view", e);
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
    {#each historyData as sessionData (sessionData.id)}
      {#if useAvatarStyle}
        <!-- Pass the callback function directly as a prop -->
        <HistoryViewAvatar session={sessionData} onOpenDiff={handleOpenDiff} />
      {:else}
        <HistoryViewTwoLine session={sessionData} onOpenDiff={handleOpenDiff} />
      {/if}
    {/each}
  </div>
</div>

<style>
  .history-panel-container {
    /* padding: 16px; */
  }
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
</style>
