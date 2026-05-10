<script lang="ts">
  import { obsidianIcon } from "../utils/actions";

  import SyncView from "./views/SyncView.svelte";
  import RoomsView from "./views/RoomsView.svelte";
  import RoomView from "./RoomView.svelte";
  import ObsidianIcon from "./ObsidianIcon.svelte";

  // import HistoryView from "./views/HistoryView.svelte";

  let { plugin } = $props();

  let activeTab = $state("sync");
  let buttons: HTMLElement[] = $state([]);

  const components = { SyncView, RoomsView };

  function showActivity() {
    activeTab = "sync";
  }

  function showRooms() {
    activeTab = "rooms";
  }

  function showHistory() {
    activeTab = "history";
  }
  console.log("obsidianIcon at import time:", obsidianIcon);

  // $effect(() => {
  //   buttons.forEach((btn) => {
  //     const iconId = btn?.getAttribute("data-icon");
  //     if (btn && iconId) setIcon(btn, iconId);
  //   });
  // });
</script>

<div class="nav-header">
  <div class="nav-buttons-container">
    <button
      type="button"
      id="backup-btn"
      use:obsidianIcon={"activity"}
      class="clickable-icon nav-action-button"
      class:is-active={activeTab === "sync"}
      aria-label="Activity"
      bind:this={buttons[0]}
      onclick={showActivity}
    >
      <!-- <ObsidianIcon iconId="activity" /> -->
    </button>
    <button
      type="button"
      id="rooms-btn"
      use:obsidianIcon={"user-round"}
      class="clickable-icon nav-action-button"
      class:is-active={activeTab === "rooms"}
      aria-label="Rooms"
      bind:this={buttons[1]}
      onclick={showRooms}
    >
      <!-- <ObsidianIcon iconId="user-round" /> -->
    </button>
    <button
      type="button"
      id="history-btn"
      use:obsidianIcon={"history"}
      class="clickable-icon nav-action-button"
      class:is-active={activeTab === "history"}
      aria-label="History"
      bind:this={buttons[2]}
      onclick={showHistory}
    >
      <!-- <ObsidianIcon iconId="history" /> -->
    </button>
  </div>
</div>

<div class="view-content">
  {#if activeTab === "sync"}
    <SyncView {plugin} />
  {:else if activeTab === "rooms"}
    <RoomsView {plugin} />
  {:else if activeTab === "history"}
    <RoomView {plugin} />
  {/if}
</div>

<style>
  /* --- all your existing styles unchanged --- */

  .nav-header {
    padding: 8px 16px;
    /* border-bottom: 1px solid var(--p2p-nexus-border-subtle); */
  }

  .nav-buttons-container {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .nav-action-button {
    background: transparent;
    border: none;
    padding: 4px;
    margin: 0;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 4px;
  }

  .nav-action-button:hover {
    background-color: var(--p2p-nexus-bg-surface-hover, rgba(0, 0, 0, 0.05));
  }

  .nav-action-button.is-active {
    color: var(--interactive-accent);
    background-color: var(--background-modifier-hover);
  }

  .view-content {
    flex: 1;
    overflow-y: auto;
    /* padding: var(--p2p-nexus-spacing-container, 16px); */
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .p2p-nexus-sidebar {
    display: flex;
    flex-direction: column;
    height: 100%;
    color: var(--p2p-nexus-text-main);
    font-family: var(--p2p-nexus-font-body);
    overflow: hidden;
  }

  .p2p-nexus-header {
    /* border-bottom: 1px solid var(--p2p-nexus-border-subtle); */
    position: sticky;
    top: 0;
    z-index: 50;
  }

  .p2p-nexus-header-inner {
    display: flex;
    padding: 0 var(--p2p-nexus-spacing-container);
  }

  .p2p-nexus-tabs {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .p2p-nexus-tabs-list {
    display: flex;
    justify-content: center;
    align-items: center;
    width: fit-content;
    margin: 0 auto;
    gap: var(--p2p-nexus-spacing-sm, 8px);
  }

  .p2p-nexus-tabs-trigger {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px 16px;
    color: var(--p2p-nexus-text-muted);
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    cursor: pointer;
    transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
    border-radius: var(--p2p-nexus-radius-DEFAULT, 4px)
      var(--p2p-nexus-radius-DEFAULT, 4px) 0 0;
  }

  .p2p-nexus-tabs-trigger svg {
    display: block;
    flex-shrink: 0;
  }

  .p2p-nexus-tabs-trigger:hover {
    color: var(--p2p-nexus-text-main);
    background-color: var(--p2p-nexus-primary-subtle);
  }

  :global(.p2p-nexus-tabs-trigger[data-state="active"]) {
    color: var(--p2p-nexus-primary);
    border-bottom-color: var(--p2p-nexus-primary);
  }

  .p2p-nexus-scroll-area {
    flex: 1;
    overflow-y: auto;
  }

  .p2p-nexus-content {
    display: flex;
    flex-direction: column;
    height: 100%;
  }

  .p2p-nexus-footer {
    padding: 12px 16px;
    border-top: 1px solid var(--p2p-nexus-border-subtle);
    background-color: var(--p2p-nexus-bg-surface);
  }

  .p2p-nexus-status {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
  }

  .p2p-nexus-status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background-color: var(--p2p-nexus-success);
    box-shadow: 0 0 0 2px var(--p2p-nexus-success-subtle);
  }
</style>
