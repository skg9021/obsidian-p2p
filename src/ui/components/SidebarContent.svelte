<script lang="ts">
  import SyncView from "./views/SyncView.svelte";
  import HistoryView from "./views/HistoryView.svelte";
  import type P2PSyncPlugin from "../../main";

  export let plugin: P2PSyncPlugin;
  export let activeTab: string = "sync";

  const views = {
    sync: SyncView,
    history: HistoryView,
  };

  $: ActiveView = views[activeTab as keyof typeof views] ?? SyncView;
</script>

<div class="p2p-sidebar-view-content">
  <svelte:component this={ActiveView} {plugin} />
</div>

<style>
  .p2p-sidebar-view-content {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
  }
</style>
