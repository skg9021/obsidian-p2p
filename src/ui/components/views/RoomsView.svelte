<script>
  let { plugin } = $props();
</script>

<div class="p2p-nexus-view">
  <div class="p2p-nexus-section">
    <h2 class="p2p-nexus-section-title">Connected Rooms</h2>
    <p class="p2p-nexus-placeholder-text">
      Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut
      aliquip ex ea commodo consequat. Managing your shared channels and local
      network peers...
    </p>

    <div class="p2p-nexus-info-card" style="margin-top: 1rem;">
      <h3>Room: Public Lobby</h3>
      <p>Lorem ipsum dolor sit amet, connected to local network.</p>
    </div>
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
