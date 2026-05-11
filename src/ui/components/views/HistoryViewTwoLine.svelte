<script lang="ts">
  import { obsidianIcon } from "../../utils/actions";

  export let session: any;
  export let onOpenDiff: (id: string) => void;

  let isCollapsed = session.isCollapsed ?? false;

  function toggleCollapse(event: Event) {
    event.stopPropagation();
    isCollapsed = !isCollapsed;
  }

  function triggerOpenDiff(event: Event) {
    if (onOpenDiff) onOpenDiff(session.id);
  }
</script>

<div class="tree-item">
  <div
    class="tree-item-self is-clickable two-line-self"
    on:click={triggerOpenDiff}
    on:keydown={(e) => (e.key === "Enter" || e.key === " ") && triggerOpenDiff(e)}
    role="button"
    tabindex="0"
  >
    <div
      class="tree-item-icon collapse-icon {isCollapsed ? 'is-collapsed' : ''}"
      style="visibility: {session.nestedEdits?.length ? 'visible' : 'hidden'}"
      on:click={toggleCollapse}
      on:keydown={(e) => (e.key === "Enter" || e.key === " ") && toggleCollapse(e)}
      role="button"
      tabindex="0"
      aria-label={isCollapsed ? "Expand" : "Collapse"}
    >
      <div use:obsidianIcon={{ iconId: "chevron-down", size: 14 }}></div>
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
        <svelte:self session={nested} {onOpenDiff} />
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
