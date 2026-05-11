<script lang="ts">
  import { loroState } from "../../loroStore";
  import HistoryViewAvatar from "./HistoryViewAvatar.svelte";
  import HistoryViewTwoLine from "./HistoryViewTwoLine.svelte";
  import { logger } from "../../../utils/logger";

  // Svelte 4 state
  let useAvatarStyle = true;

  // Real data from store
  $: historyData = $loroState.history;
  $: historyTitle = $loroState.historyTitle;

  function handleOpenDiff(session: any) {
    logger.info(`Opening diff view for ID: ${session.id || session.lamport}`);
    // Future: Logic to open a diff view for the session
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
