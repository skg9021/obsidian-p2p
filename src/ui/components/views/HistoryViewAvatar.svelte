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
  $: authorSummary = editors.map((e: { name: string }) => e.name).filter(Boolean).join(', ');
  $: hasRemovedEditor = editors.some((e: { removed?: boolean }) => Boolean(e.removed));
  $: hasExternalEdit = isSession
    ? Boolean(session.nestedEdits?.some((e: { message?: string }) => e.message === 'external edit'))
    : session.message === 'external edit';

  function formatEditorTitle(editor: { name: string; platform?: string; removed?: boolean }): string {
    const base = editor.platform === 'mobile' ? `${editor.name} · Mobile`
      : editor.platform === 'desktop' ? `${editor.name} · Desktop` : editor.name;
    return editor.removed ? `${base} (removed)` : base;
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
      {#if authorSummary}
        <span class="author-name" title={authorSummary}>{authorSummary}</span>
      {/if}
      {#if hasRemovedEditor}
        <span class="removed-badge">removed</span>
      {/if}
      <span class="message-text">{message}</span>
      {#if hasExternalEdit && message !== 'external edit'}
        <span class="external-edit-badge">external edit</span>
      {/if}
    </div>

    {#if editors.length > 0}
      <div class="avatar-group">
        {#each editors.slice(0, 3) as editor, i}
          <div
            class="avatar {editor.platform ? 'avatar-pill' : ''} {editor.removed ? 'is-removed' : ''}"
            style="background-color: {getColor(editor.personId ?? editor.id)}; z-index: {10 - i};"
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
  .author-name { font-size: var(--font-smallest); color: var(--text-normal); overflow: hidden; text-overflow: ellipsis; }
  .removed-badge, .external-edit-badge { font-size: 10px; padding: 0 4px; border-radius: 3px; flex-shrink: 0; }
  .removed-badge { color: var(--text-error); background-color: var(--background-modifier-error-hover, var(--background-modifier-hover)); }
  .external-edit-badge { color: var(--text-muted); border: 1px solid var(--background-modifier-border); }
  .avatar.is-removed { opacity: 0.65; }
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
