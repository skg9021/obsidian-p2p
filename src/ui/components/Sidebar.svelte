<script>
  import { createTabs, melt } from "@melt-ui/svelte";

  import SyncView from "./views/SyncView.svelte";
  import RoomsView from "./views/RoomsView.svelte";
  import HistoryView from "./views/HistoryView.svelte";

  let { plugin } = $props();

  const {
    elements: { root, list, content, trigger },
    states: { value: activeTab },
  } = createTabs({
    defaultValue: "sync",
  });
</script>

<div class="p2p-nexus-sidebar">
  <header class="sticky top-0 z-50 bg-background border-b border-border-subtle">
    <div class="flex px-4" use:melt={$list}>
      <div class="flex justify-center items-center w-fit mx-auto relative gap-2">
        <button
          use:melt={$trigger("sync")}
          class="nav-button"
          class:active={$activeTab === "sync"}
        >
          <span class="material-symbols-outlined text-[22px]">sync</span>
        </button>
        <button
          use:melt={$trigger("rooms")}
          class="nav-button"
          class:active={$activeTab === "rooms"}
        >
          <span class="material-symbols-outlined text-[22px]">grid_view</span>
        </button>
        <button
          use:melt={$trigger("history")}
          class="nav-button"
          class:active={$activeTab === "history"}
        >
          <span class="material-symbols-outlined text-[22px]">history</span>
        </button>
      </div>
    </div>
  </header>

  <div use:melt={$root} class="p2p-nexus-tabs">
    <div class="p2p-nexus-scroll-area">
      <div use:melt={$content("sync")} class="p2p-nexus-content">
        <SyncView {plugin} />
      </div>

      <div use:melt={$content("rooms")} class="p2p-nexus-content">
        <RoomsView {plugin} />
      </div>

      <div use:melt={$content("history")} class="p2p-nexus-content">
        <HistoryView {plugin} />
      </div>
    </div>
  </div>

  <footer class="p2p-nexus-footer">
    <div class="p2p-nexus-status">
      <span class="p2p-nexus-status-dot"></span>
      <span class="p2p-nexus-text-muted"
        >Network: <strong>Multiplexed</strong></span
      >
    </div>
  </footer>
</div>

<style>
  .p2p-nexus-sidebar {
    display: flex;
    flex-direction: column;
    height: 100%;
    color: var(--p2p-nexus-text-main);
    font-family: var(--p2p-nexus-font-body);
    overflow: hidden;
  }

  .sticky { position: sticky; }
  .top-0 { top: 0; }
  .z-50 { z-index: 50; }
  .bg-background { background-color: var(--p2p-nexus-bg-base); }
  .border-b { border-bottom: 1px solid var(--p2p-nexus-border-subtle); }
  .border-border-subtle { border-color: var(--p2p-nexus-border-subtle); }
  .flex { display: flex; }
  .px-4 { padding-left: 1rem; padding-right: 1rem; }
  .justify-center { justify-content: center; }
  .items-center { align-items: center; }
  .w-fit { width: fit-content; }
  .mx-auto { margin-left: auto; margin-right: auto; }
  .relative { position: relative; }
  .gap-2 { gap: 0.5rem; }

  .nav-button {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 0.75rem 1rem;
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    color: var(--p2p-nexus-text-muted);
    cursor: pointer;
    transition: color 0.2s, border-color 0.2s;
  }

  .nav-button:hover {
    color: var(--p2p-nexus-text-main);
  }

  .nav-button.active {
    color: var(--p2p-nexus-primary);
    border-bottom-color: var(--p2p-nexus-primary);
  }

  .text-\[22px\] { font-size: 22px; }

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
