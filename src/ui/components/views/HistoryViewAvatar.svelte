<script lang="ts">
  import { obsidianIcon } from "../../utils/actions";

  // Define props
  export let session: any;
  export let onOpenDiff: (id: string) => void;

  // Local state for collapse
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
    class="tree-item-self is-clickable"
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

    <div class="tree-item-inner">
      <span class="timestamp">{session.timestamp}</span>
      {#if session.label}
        <span class="label-text">({session.label})</span>
      {/if}
    </div>

    <div class="avatar-group">
      {#each session.editors.slice(0, 3) as editor, i}
        <div
          class="avatar"
          style="background-color: {editor.color}; z-index: {10 - i};"
          title={editor.name}
        >
          {editor.initials}
        </div>
      {/each}
      {#if session.editors.length > 3}
        <div class="avatar more-avatar" style="z-index: 1;">
          +{session.editors.length - 3}
        </div>
      {/if}
    </div>
  </div>

  {#if session.nestedEdits && !isCollapsed}
    <div class="tree-item-children">
      {#each session.nestedEdits as nested (nested.id)}
        <!-- Recursive call passing the callback down -->
        <svelte:self session={nested} {onOpenDiff} />
      {/each}
    </div>
  {/if}
</div>

<style>
  /* Same styles as provided previously */
  .tree-item-inner {
    display: flex;
    gap: 6px;
    align-items: baseline;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .timestamp {
    font-size: var(--font-ui-small);
  }
  .label-text {
    font-size: var(--font-smallest);
    color: var(--text-muted);
  }
  .avatar-group {
    display: flex;
    margin-left: auto;
    padding-left: 8px;
  }
  .avatar {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 9px;
    font-weight: 600;
    color: white;
    border: 2px solid var(--background-secondary);
    margin-left: -6px;
  }
  .avatar:first-child {
    margin-left: 0;
  }
  .more-avatar {
    background-color: var(--background-modifier-border);
    color: var(--text-normal);
  }
</style>
