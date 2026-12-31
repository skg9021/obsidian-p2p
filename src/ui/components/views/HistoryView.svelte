<script lang="ts">
  import { loroState } from "../../loroStore";
  import HistoryViewAvatar from "./HistoryViewAvatar.svelte";
  import HistoryViewTwoLine from "./HistoryViewTwoLine.svelte";
  import { getHistoryKey } from "../../../core/history/history-utils";
  import type { CollatedEditor, HistoryAuthor } from "../../../core/history/history-types";
  import { logger } from "../../../utils/logger";
  import { VIEW_TYPE_HISTORY_DIFF } from "../../views/HistoryDiffView";
  import type P2PSyncPlugin from "../../../main";

  export let plugin: P2PSyncPlugin;
  let useAvatarStyle = true;
  let selectedKey: string | null = null;
  let lastDocId: string | null = null;

  $: historyData = $loroState.history;
  $: historyTitle = $loroState.historyTitle;
  $: currentPath = $loroState.currentPath;
  $: currentDocId = $loroState.currentDocId;

  $: if (currentDocId !== lastDocId) {
    lastDocId = currentDocId;
    selectedKey = null;
  }

  async function handleOpenDiff(session: {
    id?: string;
    peerId?: string;
    peerName?: string;
    author?: HistoryAuthor;
    lamport?: number;
    label?: string;
    timestamp: number;
    frontiers?: unknown[];
    deps?: unknown[];
    editors?: CollatedEditor[];
    nestedEdits?: Array<{ frontiers?: unknown[]; deps?: unknown[] }>;
  }) {
    const historyService = plugin.getHistoryService();
    const core = plugin.getSyncCore();
    if (!historyService || !core || !currentDocId || !currentPath) {
      logger.warn("No active note history available for diff");
      return;
    }

    const isSession = Array.isArray(session.nestedEdits) && session.nestedEdits.length > 0;
    const afterFrontiers = isSession ? session.nestedEdits![0]?.frontiers : session.frontiers;
    if (!afterFrontiers || afterFrontiers.length === 0) {
      logger.warn("No frontiers found for session");
      return;
    }

    const beforeFrontiers = isSession
      ? session.nestedEdits![session.nestedEdits!.length - 1]?.deps
      : session.deps;
    const hasParent = Array.isArray(beforeFrontiers) && beforeFrontiers.length > 0;

    selectedKey = isSession
      ? (session.id ?? null)
      : session.peerId !== undefined && session.lamport !== undefined
        ? getHistoryKey({ peerId: session.peerId, lamport: session.lamport })
        : null;

    try {
      const selectedContent = await historyService.textAt(
        currentDocId,
        afterFrontiers as Parameters<typeof historyService.textAt>[1],
      );
      const previousContent = hasParent
        ? await historyService.textAt(
            currentDocId,
            beforeFrontiers as Parameters<typeof historyService.textAt>[1],
          )
        : "";
      const fileName = plugin.app.workspace.getActiveFile()?.name || currentPath;

      const { workspace } = plugin.app;
      let leaf = workspace.getLeavesOfType(VIEW_TYPE_HISTORY_DIFF)[0];
      if (!leaf) {
        leaf = workspace.getLeaf("tab");
      }

      const baseLabel =
        session.label ||
        (session.timestamp > 0 ? new Date(session.timestamp).toLocaleString() : "Initial version");
      const authorLabel = isSession
        ? (session.editors ?? [])
            .map((e) => (e.removed ? `${e.name} (removed)` : e.name))
            .join(", ")
        : session.peerName
          ? session.author?.kind === "member" && session.author.removed
            ? `${session.peerName} (removed)`
            : session.peerName
          : "";
      const versionLabel = authorLabel ? `${baseLabel} · ${authorLabel}` : baseLabel;

      await leaf.setViewState({
        type: VIEW_TYPE_HISTORY_DIFF,
        active: true,
        state: {
          previousContent,
          selectedContent,
          hasParent,
          fileName,
          filePath: currentPath,
          docId: currentDocId,
          frontiers: afterFrontiers,
          versionLabel,
        },
      });

      workspace.revealLeaf(leaf);
    } catch (e) {
      logger.error("Failed to open history diff view", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
</script>

<div class="history-panel-container">
  <div class="header-actions">
    <h3 class="history-title">{historyTitle}</h3>
    <button class="mod-cta" on:click={() => (useAvatarStyle = !useAvatarStyle)}>
      Toggle Layout
    </button>
  </div>

  <div class="nav-folder-children">
    {#if historyData.length === 0}
      <p class="p2p-history-empty">No history entries for this view yet.</p>
    {:else}
      {#each historyData as sessionData (sessionData.id)}
        {#if useAvatarStyle}
          <HistoryViewAvatar session={sessionData} {selectedKey} onOpenDiff={handleOpenDiff} />
        {:else}
          <HistoryViewTwoLine session={sessionData} {selectedKey} onOpenDiff={handleOpenDiff} />
        {/if}
      {/each}
    {/if}
  </div>
</div>

<style>
  .header-actions {
    margin-bottom: 16px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0 12px;
  }
  .history-title {
    margin: 0;
    font-size: var(--font-ui-medium);
    color: var(--text-normal);
  }
  .p2p-history-empty {
    padding: 0 12px;
    color: var(--text-muted);
    font-size: var(--font-ui-small);
  }
</style>
