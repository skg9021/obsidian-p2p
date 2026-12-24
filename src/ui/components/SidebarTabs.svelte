<script lang="ts">
  import { obsidianIcon } from "../utils/actions";
  import { createEventDispatcher } from "svelte";

  const dispatch = createEventDispatcher();

  export let activeTab: string = "sync";

  function setTab(tab: string) {
    dispatch("tabChange", tab);
  }
</script>

<div class="p2p-sidebar-tabs" role="tablist" aria-label="P2P Sync panels">
  <div class="p2p-sidebar-tabs-list">
    <button
      type="button"
      id="backup-btn"
      role="tab"
      aria-selected={activeTab === "sync"}
      class="clickable-icon p2p-sidebar-tab-btn"
      class:is-active={activeTab === "sync"}
      aria-label="Sync"
      on:click={() => setTab("sync")}
    >
      <span class="p2p-sidebar-tab-icon" use:obsidianIcon={{ iconId: "activity", size: 16 }}></span>
      <span class="p2p-sidebar-tab-label">Sync</span>
    </button>
    <button
      type="button"
      id="history-btn"
      role="tab"
      aria-selected={activeTab === "history"}
      class="clickable-icon p2p-sidebar-tab-btn"
      class:is-active={activeTab === "history"}
      aria-label="History"
      on:click={() => setTab("history")}
    >
      <span class="p2p-sidebar-tab-icon" use:obsidianIcon={{ iconId: "history", size: 16 }}></span>
      <span class="p2p-sidebar-tab-label">History</span>
    </button>
  </div>
</div>

<style>
  .p2p-sidebar-tabs {
    flex-shrink: 0;
    padding: 8px 12px;
    border-bottom: 1px solid var(--p2p-nexus-border-subtle, var(--divider-color));
    background-color: var(--background-secondary);
  }

  .p2p-sidebar-tabs-list {
    display: flex;
    gap: 6px;
    align-items: center;
  }

  .p2p-sidebar-tab-btn {
    background: transparent;
    border: none;
    padding: 6px 10px;
    min-height: 32px;
    margin: 0;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border-radius: 6px;
    font-size: var(--font-ui-small);
    font-weight: 500;
    color: var(--text-muted);
  }

  .p2p-sidebar-tab-icon {
    display: inline-flex;
    align-items: center;
    line-height: 1;
  }

  .p2p-sidebar-tab-btn:hover {
    color: var(--text-normal);
    background-color: var(--p2p-nexus-bg-surface-hover, var(--background-modifier-hover));
  }

  .p2p-sidebar-tab-btn.is-active {
    color: var(--interactive-accent);
    background-color: var(--background-modifier-hover);
  }
</style>
