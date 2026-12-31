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
  $: memberAuthor = session.author?.kind === 'member' ? session.author : null;
  $: editors = session.editors || [{
    id: memberAuthor?.personId ?? session.peerId,
    name: session.peerName,
    initials: getInitials(memberAuthor ? memberAuthor.displayName : session.peerName),
    color: getColor(memberAuthor?.personId ?? session.peerId),
    platform: session.peerPlatform,
    ...(memberAuthor ? { personId: memberAuthor.personId, removed: memberAuthor.removed } : {}),
  }];
  $: hasExternalEdit = isSession
    ? Boolean(session.nestedEdits?.some((e: { message?: string }) => e.message === 'external edit'))
    : session.message === 'external edit';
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
        {#if hasExternalEdit && message !== 'external edit'}
          <span class="external-edit-badge">external edit</span>
        {/if}
      </div>

      {#if editors.length > 0}
        <div class="bottom-line">
          {#each editors as editor, i}
            <span class="editor-indicator">
              <span
                class="color-dot"
                style="background-color: {getColor(editor.personId ?? editor.id)};"
              ></span>
              {#if editor.platform}
                <span
                  class="platform-icon"
                  aria-label={editor.platform === 'mobile' ? 'Mobile device' : 'Desktop device'}
                  use:obsidianIcon={{ iconId: editor.platform === 'mobile' ? 'smartphone' : 'monitor', size: 12 }}
                ></span>
              {/if}
              <span>{editor.name}</span>
              {#if editor.removed}
                <span class="removed-badge">removed</span>
              {/if}
              {#if i < editors.length - 1}<span>,</span>{/if}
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
  .removed-badge, .external-edit-badge { font-size: 10px; padding: 0 4px; border-radius: 3px; }
  .removed-badge { color: var(--text-error); background-color: var(--background-modifier-error-hover, var(--background-modifier-hover)); }
  .external-edit-badge { color: var(--text-muted); border: 1px solid var(--background-modifier-border); }
</style>
