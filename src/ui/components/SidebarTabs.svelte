<script lang="ts">
  import { obsidianIcon } from "../utils/actions";
  import { createEventDispatcher } from "svelte";

  const dispatch = createEventDispatcher();

  export let activeTab: string = "sync";

  function setTab(tab: string) {
    dispatch("tabChange", tab);
  }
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
      on:click={() => setTab("sync")}
    ></button>
    <button
      type="button"
      id="rooms-btn"
      use:obsidianIcon={"user-round"}
      class="clickable-icon nav-action-button"
      class:is-active={activeTab === "rooms"}
      aria-label="Rooms"
      on:click={() => setTab("rooms")}
    ></button>
    <button
      type="button"
      id="history-btn"
      use:obsidianIcon={"history"}
      class="clickable-icon nav-action-button"
      class:is-active={activeTab === "history"}
      aria-label="History"
      on:click={() => setTab("history")}
    ></button>
  </div>
</div>

<style>
  .nav-header {
    padding: 8px 16px;
    border-bottom: 1px solid var(--p2p-nexus-border-subtle, var(--divider-color));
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
    background-color: var(--p2p-nexus-bg-surface-hover, var(--background-modifier-hover));
  }

  .nav-action-button.is-active {
    color: var(--interactive-accent);
    background-color: var(--background-modifier-hover);
  }
</style>
