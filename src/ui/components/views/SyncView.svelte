<script>
  let { plugin } = $props();
</script>

<div class="p2p-nexus-view">
  <div class="p2p-nexus-section">
    <h2 class="p2p-nexus-section-title">Sync Activity</h2>
    <p class="p2p-nexus-placeholder-text">
      Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod
      tempor incididunt ut labore et dolore magna aliqua. Syncing your vault
      state across the peer-to-peer network...
    </p>
    <button class="p2p-nexus-button-primary" disabled style="margin-top: 1rem;">
      Force Reconciliation
    </button>
  </div>
</div>

<style>
  .p2p-nexus-view {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .p2p-nexus-placeholder-text {
    color: var(--p2p-nexus-text-muted);
    font-size: 0.85rem;
    line-height: 1.5;
  }
</style>
