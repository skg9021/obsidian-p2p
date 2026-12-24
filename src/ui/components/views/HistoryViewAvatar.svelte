<script lang="ts">
  import { obsidianIcon } from "../../utils/actions";
  import { getInitials, getColor, formatTime, getHistoryKey } from "../../../core/history/history-utils";

  export let session: any; // CollatedSession | HistoryItem
  export let selectedKey: string | null = null;
  export let onOpenDiff: (session: any) => void;

  let isCollapsed = true;

  // Derive display values reactively
  $: isSession = !!session.nestedEdits;
  $: itemKey = isSession ? session.id : getHistoryKey(session);
  $: isSelected = selectedKey !== null && selectedKey === itemKey;
  $: editors = session.editors || [{
    id: session.peerId,
    name: session.peerName,
    initials: getInitials(session.peerName),
    color: getColor(session.peerId),
    platform: session.peerPlatform
  }];

  function formatEditorTitle(editor: { name: string; platform?: string }): string {
    if (editor.platform === 'mobile') return `${editor.name} · Mobile`;
    if (editor.platform === 'desktop') return `${editor.name} · Desktop`;
    return editor.name;
  }
  $: timestamp = session.timestamp;
  $: label = session.label || formatTime(session.timestamp);
  
  // Prioritize "Special" messages (like Restores) in the session summary
  $: firstNestedMessage = isSession && session.nestedEdits?.[0]?.message;
  $: hasSpecialMessage = firstNestedMessage && 
                         firstNestedMessage !== 'Edited note content' && 
                         firstNestedMessage !== 'Synchronized vault updates';
  
  $: message = hasSpecialMessage 
    ? firstNestedMessage 
    : (session.message || (isSession ? `${session.nestedEdits.length} edits` : "Edit"));

  function toggleCollapse(e: Event) {
    e.stopPropagation();
    isCollapsed = !isCollapsed;
  }
</script>

<div class="tree-item {isSession ? 'nav-folder' : ''}">
  <div
    class="tree-item-self is-clickable"
    class:is-active={isSelected}
    aria-current={isSelected ? "true" : undefined}
    on:click={() => onOpenDiff(session)}
    on:keydown={(e) => (e.key === "Enter" || e.key === " ") && onOpenDiff(session)}
    role="button"
    tabindex="0"
  >
    <div
      class="tree-item-icon collapse-icon {isCollapsed ? 'is-collapsed' : ''}"
      style="visibility: {isSession ? 'visible' : 'hidden'}"
      on:click={toggleCollapse}
      on:keydown={(e) => (e.key === "Enter" || e.key === " ") && toggleCollapse(e)}
      role="button"
      tabindex="0"
      aria-label={isCollapsed ? "Expand" : "Collapse"}
    >
      <div use:obsidianIcon={{ iconId: "chevron-down", size: 14 }}></div>
    </div>

    <div class="tree-item-inner">
      <span class="timestamp">{label}</span>
      <span class="message-text">{message}</span>
    </div>

    {#if editors.length > 0}
      <div class="avatar-group">
        {#each editors.slice(0, 3) as editor, i}
          <div
            class="avatar {editor.platform ? 'avatar-pill' : ''}"
            style="background-color: {editor.color}; z-index: {10 - i};"
            title={formatEditorTitle(editor)}
          >
            {#if editor.platform}
              <span
                class="platform-badge-icon"
                use:obsidianIcon={{ iconId: editor.platform === 'mobile' ? 'smartphone' : 'monitor', size: 10 }}
              ></span>
            {/if}
            <span>{editor.initials}</span>
          </div>
        {/each}
        {#if editors.length > 3}
          <div class="avatar more-avatar" style="z-index: 1;">
            +{editors.length - 3}
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if isSession && !isCollapsed}
    <div class="tree-item-children">
      {#each session.nestedEdits as nested (getHistoryKey(nested))}
        <svelte:self session={nested} {selectedKey} {onOpenDiff} />
      {/each}
    </div>
  {/if}
</div>

<style>
  /* Same styles as provided previously */
  .tree-item-self.is-active {
    background-color: var(--background-modifier-active-hover, var(--background-modifier-hover));
    box-shadow: inset 3px 0 0 var(--interactive-accent);
    color: var(--text-normal);
  }
  .tree-item-self.is-active .timestamp {
    font-weight: 600;
    color: var(--text-normal);
  }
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
  .label-text, .message-text {
    font-size: var(--font-smallest);
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .avatar-group {
    display: flex;
    margin-left: auto;
    padding-left: 8px;
  }
  .avatar {
    min-width: 20px;
    height: 20px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 2px;
    font-size: 9px;
    font-weight: 600;
    color: white;
    border: 2px solid var(--background-secondary);
    margin-left: -6px;
  }
  .avatar-pill {
    padding: 0 5px;
  }
  .platform-badge-icon {
    display: inline-flex;
    align-items: center;
    line-height: 1;
  }
  .avatar:first-child {
    margin-left: 0;
  }
  .more-avatar {
    background-color: var(--background-modifier-border);
    color: var(--text-normal);
  }
</style>
