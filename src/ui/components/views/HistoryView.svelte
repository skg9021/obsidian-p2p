<script lang="ts">
  import HistoryViewAvatar from "./HistoryViewAvatar.svelte";
  import HistoryViewTwoLine from "./HistoryViewTwoLine.svelte";

  let { plugin } = $props();

  // Svelte 5 state for the A/B testing toggle
  let useAvatarStyle = $state(true);

  // Mock data stored in state so it can update reactively later
  let historyData = $state([
    {
      id: "session-1",
      timestamp: "9 May 2026, 23:20",
      label: "First One",
      isCollapsed: false,
      editors: [
        { id: "u1", name: "Person 1", initials: "P1", color: "#4A90E2" },
        { id: "u2", name: "Person 2", initials: "P2", color: "#50E3C2" },
      ],
      nestedEdits: [
        {
          id: "edit-1a",
          timestamp: "9 May 2026, 23:17",
          label: "Nest One",
          editors: [
            { id: "u1", name: "Person 1", initials: "P1", color: "#4A90E2" },
          ],
        },
        {
          id: "edit-1b",
          timestamp: "9 May 2026, 23:15",
          label: "Nest Two",
          editors: [
            { id: "u2", name: "Person 2", initials: "P2", color: "#50E3C2" },
          ],
        },
      ],
    },
  ]);

  // Svelte 5 callback function (replaces event dispatchers)
  function handleOpenDiff(sessionId: string) {
    console.log(`Opening diff view for ID: ${sessionId}`);
  }
</script>

<div class="history-panel-container">
  <div class="header-actions">
    <button class="mod-cta" onclick={() => (useAvatarStyle = !useAvatarStyle)}>
      Toggle Layout (A/B Test)
    </button>
  </div>

  <div class="nav-folder-children">
    {#each historyData as sessionData (sessionData.id)}
      {#if useAvatarStyle}
        <!-- Pass the callback function directly as a prop -->
        <HistoryViewAvatar session={sessionData} onOpenDiff={handleOpenDiff} />
      {:else}
        <HistoryViewTwoLine session={sessionData} onOpenDiff={handleOpenDiff} />
      {/if}
    {/each}
  </div>
</div>

<style>
  .history-panel-container {
    padding: 16px;
  }
  .header-actions {
    margin-bottom: 16px;
    display: flex;
    justify-content: flex-end;
  }
</style>
