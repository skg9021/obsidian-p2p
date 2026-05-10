<script lang="ts">
  import { untrack } from "svelte";
  import { obsidianIcon } from "../../utils/actions";
  import HistoryViewTwoLine from "./HistoryViewTwoLine.svelte";

  let {
    session,
    onOpenDiff,
  }: { session: any; onOpenDiff: (id: string) => void } = $props();

  let isCollapsed = $state(untrack(() => session.isCollapsed) ?? false);

  function toggleCollapse(event: MouseEvent) {
    event.stopPropagation();
    isCollapsed = !isCollapsed;
  }

  function triggerOpenDiff() {
    if (onOpenDiff) onOpenDiff(session.id);
  }
</script>

<div class="tree-item">
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="tree-item-self is-clickable two-line-self"
    onclick={triggerOpenDiff}
  >
    <div
      class="tree-item-icon collapse-icon {isCollapsed ? 'is-collapsed' : ''}"
      style="visibility: {session.nestedEdits?.length ? 'visible' : 'hidden'}"
      onclick={toggleCollapse}
    >
      {#if isCollapsed}
        <div use:obsidianIcon={{ iconId: "chevron-right", size: 14 }}></div>
      {:else}
        <div use:obsidianIcon={{ iconId: "chevron-down", size: 14 }}></div>
      {/if}
    </div>

    <div class="content-wrapper">
      <div class="top-line">
        <span class="timestamp">{session.timestamp}</span>
        {#if session.label}
          <span class="label-text">({session.label})</span>
        {/if}
      </div>

      <div class="bottom-line">
        {#each session.editors as editor, i}
          <span class="editor-indicator">
            <span class="color-dot" style="background-color: {editor.color};"
            ></span>
            {editor.name}{i < session.editors.length - 1 ? "," : ""}
          </span>
        {/each}
      </div>
    </div>
  </div>

  {#if session.nestedEdits && !isCollapsed}
    <div class="tree-item-children">
      {#each session.nestedEdits as nested (nested.id)}
        <HistoryViewTwoLine session={nested} {onOpenDiff} />
      {/each}
    </div>
  {/if}
</div>

<style>
  /* Same styles as provided previously */
  .two-line-self {
    align-items: flex-start;
    padding-top: 6px;
    padding-bottom: 6px;
  }
  .content-wrapper {
    display: flex;
    flex-direction: column;
    width: 100%;
    gap: 2px;
  }
  .top-line {
    display: flex;
    gap: 6px;
    align-items: baseline;
  }
  .timestamp {
    font-size: var(--font-ui-small);
    font-weight: 500;
  }
  .label-text {
    font-size: var(--font-smallest);
    color: var(--text-muted);
  }
  .bottom-line {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    font-size: var(--font-smallest);
    color: var(--text-muted);
  }
  .editor-indicator {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .color-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    display: inline-block;
  }
</style>
