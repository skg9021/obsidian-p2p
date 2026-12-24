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
    class="tree-item-self is-clickable two-line-self"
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

    <div class="content-wrapper">
      <div class="top-line">
        <span class="timestamp">{label}</span>
        <span class="message-text">({message})</span>
      </div>

      {#if editors.length > 0}
        <div class="bottom-line">
          {#each editors as editor, i}
            <span class="editor-indicator">
              <span class="color-dot" style="background-color: {editor.color};"></span>
              {#if editor.platform}
                <span
                  class="platform-icon"
                  aria-label={editor.platform === 'mobile' ? 'Mobile device' : 'Desktop device'}
                  use:obsidianIcon={{ iconId: editor.platform === 'mobile' ? 'smartphone' : 'monitor', size: 12 }}
                ></span>
              {/if}
              {editor.name}{i < editors.length - 1 ? "," : ""}
            </span>
          {/each}
        </div>
      {/if}
    </div>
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
  .two-line-self {
    align-items: flex-start;
    padding-top: 6px;
    padding-bottom: 6px;
  }
  .tree-item-self.is-active {
    background-color: var(--background-modifier-active-hover, var(--background-modifier-hover));
    box-shadow: inset 3px 0 0 var(--interactive-accent);
    color: var(--text-normal);
  }
  .tree-item-self.is-active .timestamp {
    font-weight: 600;
    color: var(--text-normal);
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
  .label-text, .message-text {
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
  .platform-icon {
    display: inline-flex;
    align-items: center;
    color: var(--text-muted);
  }
</style>
