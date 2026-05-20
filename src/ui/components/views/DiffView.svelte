<script lang="ts">
  import { Notice } from "obsidian";
  import { diff_match_patch } from "diff-match-patch";

  export let historicalContent: string = "";
  export let currentContent: string = "";
  export let fileName: string = "";
  export let nodeId: string = "";
  export let onRestore: (content: string) => Promise<void> = async () => {};

  const dmp = new diff_match_patch();

  $: {
    console.log("[DiffView] historicalContent length:", historicalContent?.length);
    console.log("[DiffView] currentContent length:", currentContent?.length);
    console.log("[DiffView] nodeId:", nodeId);
  }

  $: diffs = dmp.diff_main(historicalContent || "", currentContent || "");
  $: {
    dmp.diff_cleanupSemantic(diffs);
    console.log("[DiffView] diffs count:", diffs.length);
  }

  function handleCopyHistorical() {
    navigator.clipboard.writeText(historicalContent);
    new Notice("Historical version copied to clipboard");
  }

  function handleCopyCurrent() {
    navigator.clipboard.writeText(currentContent);
    new Notice("Current version copied to clipboard");
  }

  function handleCopyDiff() {
    let diffText = "";
    diffs.forEach(([type, text]) => {
      if (type === 1) diffText += `+ ${text}\n`;
      else if (type === -1) diffText += `- ${text}\n`;
      else diffText += `  ${text}\n`;
    });
    navigator.clipboard.writeText(diffText);
    new Notice("Diff copied to clipboard");
  }

  async function handleRestore() {
    if (onRestore) {
      await onRestore(historicalContent);
    }
  }
</script>

<div class="p2p-diff-view">
  <div class="glass-header">
    <div class="file-info">
      <div class="file-icon-wrapper">
        <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg>
      </div>
      <div class="file-details">
        <span class="file-name">{fileName}</span>
        <span class="file-meta">Comparing historical commit with current local state</span>
      </div>
    </div>
    <div class="action-group">
      <button class="action-btn restore-btn" on:click={handleRestore} title="Restore this version">
        <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>
        Restore
      </button>
      <div class="button-divider"></div>
      <button class="action-btn secondary" on:click={handleCopyHistorical} title="Copy this version">
        Copy This
      </button>
      <button class="action-btn secondary" on:click={handleCopyDiff} title="Copy diff as text">
        Copy Diff
      </button>
    </div>
  </div>

  <div class="diff-container">
    <div class="diff-stats-bar">
      <div class="stat-item added">
        <span class="dot"></span> {diffs.filter(d => d[0] === 1).length} additions
      </div>
      <div class="stat-item removed">
        <span class="dot"></span> {diffs.filter(d => d[0] === -1).length} deletions
      </div>
    </div>

    <div class="diff-scroll-area">
      {#if diffs.length === 0 || (diffs.length === 1 && diffs[0][0] === 0 && diffs[0][1].length === 0)}
        <div class="empty-diff-message">
          <svg viewBox="0 0 24 24" width="48" height="48" stroke="currentColor" stroke-width="1" fill="none" opacity="0.3"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
          <p>No differences detected between these versions.</p>
          <span class="sub-text">The content is identical or both versions are empty.</span>
        </div>
      {:else}
        <div class="diff-lines">
          {#each diffs as [type, text]}
            {#if type === 0}
              <span class="line-segment unchanged">{text}</span>
            {:else if type === 1}
              <span class="line-segment added">{text}</span>
            {:else if type === -1}
              <span class="line-segment removed">{text}</span>
            {/if}
          {/each}
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .p2p-diff-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    background-color: var(--background-primary);
    color: var(--text-normal);
  }

  .glass-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 12px 20px;
    background: var(--background-secondary-alt);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--background-modifier-border);
    z-index: 10;
  }

  .file-info {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .file-icon-wrapper {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    background: var(--background-primary);
    border-radius: 8px;
    color: var(--text-accent);
    box-shadow: 0 2px 4px rgba(0,0,0,0.1);
  }

  .file-details {
    display: flex;
    flex-direction: column;
  }

  .file-name {
    font-weight: 600;
    font-size: 14px;
    color: var(--text-normal);
  }

  .file-meta {
    font-size: 11px;
    color: var(--text-muted);
  }

  .action-group {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .button-divider {
    width: 1px;
    height: 20px;
    background-color: var(--background-modifier-border);
    margin: 0 4px;
  }

  .action-btn {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
    border: 1px solid transparent;
  }

  .restore-btn {
    background-color: var(--interactive-accent);
    color: white;
    border: none;
  }

  .restore-btn:hover {
    background-color: var(--interactive-accent-hover);
    transform: translateY(-1px);
    box-shadow: 0 4px 12px rgba(0,0,0,0.1);
  }

  .action-btn.secondary {
    background-color: var(--background-primary);
    border: 1px solid var(--background-modifier-border);
    color: var(--text-normal);
  }

  .action-btn.secondary:hover {
    background-color: var(--background-secondary);
    border-color: var(--text-muted);
  }

  .diff-container {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background-color: var(--background-primary);
  }

  .diff-stats-bar {
    display: flex;
    gap: 16px;
    padding: 8px 24px;
    background-color: var(--background-primary-alt);
    border-bottom: 1px solid var(--background-modifier-border);
    font-size: 11px;
    color: var(--text-muted);
  }

  .stat-item {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
  }

  .stat-item.added .dot { background-color: var(--text-success); }
  .stat-item.removed .dot { background-color: var(--text-error); }

  .diff-scroll-area {
    flex: 1;
    overflow-y: auto;
    padding: 24px;
  }

  .diff-lines {
    font-family: var(--font-monospace);
    font-size: 13px;
    line-height: 1.6;
    white-space: pre-wrap;
    word-break: break-word;
  }
 
  .empty-diff-message {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    height: 100%;
    text-align: center;
    padding: 40px;
    color: var(--text-muted);
  }
 
  .empty-diff-message p {
    margin: 16px 0 4px;
    font-size: 16px;
    font-weight: 500;
    color: var(--text-normal);
  }
 
  .empty-diff-message .sub-text {
    font-size: 12px;
    opacity: 0.7;
  }

  .line-segment {
    padding: 1px 0;
  }

  .unchanged {
    color: var(--text-normal);
    opacity: 0.8;
  }

  .added {
    background-color: rgba(45, 200, 100, 0.15);
    color: var(--text-success);
  }

  .removed {
    background-color: rgba(255, 80, 80, 0.15);
    color: var(--text-error);
    text-decoration: line-through;
  }
</style>
