<script>
  let { plugin } = $props();
</script>

<div class="p2p-nexus-view">
  <section class="p2p-nexus-section">
    <header class="p2p-nexus-section-header">
      <h3 class="p2p-nexus-section-label">CONNECTED ROOMS</h3>
    </header>
    <div class="p2p-nexus-section-body">
      <p class="p2p-nexus-placeholder-text">
        Managing your shared channels and local network peers...
      </p>
      
      <div class="p2p-card" style="margin-top: 1rem;">
        <div class="p2p-display-md">Public Lobby</div>
        <p class="p2p-nexus-placeholder-text" style="margin-top: 4px;">Connected to local network.</p>
      </div>
    </div>
  </section>
</div>

<style>
  .p2p-nexus-view {
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .p2p-nexus-section {
    background-color: var(--p2p-nexus-bg-surface);
    border: 1px solid var(--p2p-nexus-border-subtle);
    border-radius: var(--p2p-nexus-radius-lg);
    overflow: hidden;
  }

  .p2p-nexus-section-header {
    padding: 8px 12px;
    border-bottom: 1px solid rgba(0, 0, 0, 0.05);
    background-color: rgba(0, 0, 0, 0.02);
  }

  .p2p-nexus-section-label {
    font-family: var(--p2p-nexus-font-display);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.05em;
    color: var(--p2p-nexus-text-main);
    margin: 0;
  }

  .p2p-nexus-section-body {
    padding: 12px;
  }

  .p2p-nexus-placeholder-text {
    color: var(--p2p-nexus-text-muted);
    font-size: 13px;
    line-height: 1.5;
    margin: 0;
  }
</style>
