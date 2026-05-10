<script lang="ts">
  import { untrack } from "svelte";
  import { obsidianIcon } from "../../utils/actions";
  import HistoryViewAvatar from "./HistoryViewAvatar.svelte";

  // Define props with types
  let {
    session,
    onOpenDiff,
  }: { session: any; onOpenDiff: (id: string) => void } = $props();

  // Local state for collapse so we don't mutate the parent prop directly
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
  <div class="tree-item-self is-clickable" onclick={triggerOpenDiff}>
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
        <HistoryViewAvatar session={nested} {onOpenDiff} />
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
