<script lang="ts">
  import SyncView from "./views/SyncView.svelte";
  import RoomsView from "./views/RoomsView.svelte";
  import HistoryView from "./views/HistoryView.svelte";

  export let plugin: any;
  export let activeTab: string = "sync";

  const views = {
    sync: SyncView,
    rooms: RoomsView,
    history: HistoryView,
  };

  $: ActiveView = views[activeTab as keyof typeof views];
</script>

<div class="p2p-sidebar-view-content">
  {#if ActiveView}
    <svelte:component this={ActiveView} {plugin} />
  {/if}
</div>

<style>
  .p2p-sidebar-view-content {
    flex: 1;
    overflow-y: auto;
    height: 100%;
  }
</style>
