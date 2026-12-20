<script lang="ts">
  import { downloadQueue } from "../../loroStore";

  $: queue = $downloadQueue;
  $: percent = queue.total > 0 ? Math.min(100, Math.round((queue.completed / queue.total) * 100)) : 0;
</script>

{#if queue.running || queue.total > 0}
  <div class="p2p-download-queue">
    <div class="p2p-queue-header">
      <span class="p2p-queue-title">Downloads</span>
      <span class="p2p-queue-count">{queue.completed} / {queue.total}</span>
    </div>
    <div class="p2p-queue-bar">
      <div class="p2p-queue-fill" style="width: {percent}%;"></div>
    </div>
  </div>
{/if}

<style>
  .p2p-download-queue {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border-radius: 6px;
    background-color: var(--background-secondary);
    font-size: var(--font-ui-small);
  }
  .p2p-queue-header {
    display: flex;
    justify-content: space-between;
    color: var(--text-muted);
  }
  .p2p-queue-bar {
    height: 6px;
    border-radius: 3px;
    background-color: var(--background-modifier-border);
    overflow: hidden;
  }
  .p2p-queue-fill {
    height: 100%;
    background-color: var(--interactive-accent);
    transition: width 0.2s ease;
  }
</style>
