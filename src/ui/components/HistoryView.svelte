<script lang="ts">
    import { loroState } from '../loroStore';
    import type P2PSyncPlugin from '../../main';

    // Explicitly reference to prevent 'loroState is not defined' warnings during build
    loroState;

    export let plugin: P2PSyncPlugin | undefined;

    $: history = $loroState.history || [];
    $: isDetached = $loroState.isDetached;
    $: historyTitle = $loroState.historyTitle || 'Activity Feed';
    $: currentDoc = $loroState.currentDoc;

    let expandedCommitId: string | null = null;
    let selectedDiff: any[] | null = null;

    function formatTime(ts: number) {
        const date = new Date(ts);
        const now = new Date();
        const isToday = date.toDateString() === now.toDateString();
        
        if (isToday) {
            return `Today at ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        }
        return date.toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    }

    function getCommitId(item: any) {
        return `${item.peerId}-${item.lamport}`;
    }

    function getInitials(name: string) {
        if (!name) return '?';
        return name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2);
    }

    async function toggleDiff(item: any) {
        const id = getCommitId(item);
        if (expandedCommitId === id) {
            expandedCommitId = null;
            selectedDiff = null;
            return;
        }

        expandedCommitId = id;
        if (plugin?.loroService) {
            selectedDiff = plugin.loroService.getDiff(item.deps, item.frontiers, currentDoc);
        }
    }

    async function checkout(item: any) {
        if (plugin?.loroService) {
            await plugin.loroService.checkout(item.frontiers, currentDoc);
        }
    }

    async function returnToPresent() {
        if (plugin?.loroService) {
            await plugin.loroService.checkoutToLatest(currentDoc);
        }
    }
</script>

<div class="p2p-history-container">
    <div class="p2p-timeline-header">
        <span class="p2p-label-sm">{historyTitle}</span>
        {#if isDetached}
            <button class="p2p-badge mint clickable" on:click={returnToPresent}>RESTORE PRESENT</button>
        {/if}
    </div>

    <div class="p2p-timeline">
        {#if history.length === 0}
            <div class="p2p-empty-state">No synchronization history found.</div>
        {/if}
        
        {#each history as item, i}
            <div class="p2p-history-card p2p-card" class:active={expandedCommitId === getCommitId(item)}>
                {#if i === 0 && !isDetached}
                    <div class="p2p-active-marker"></div>
                {/if}
                
                <div 
                    class="p2p-card-header" 
                    on:click={() => toggleDiff(item)} 
                    on:keydown={(e) => e.key === 'Enter' && toggleDiff(item)}
                    role="button" 
                    tabindex="0"
                >
                    <div class="p2p-avatar" style="background-color: var(--da-surface-highest)">
                        {getInitials(item.peerName)}
                    </div>
                    <div class="p2p-commit-info">
                        <div class="p2p-peer-row">
                            <span class="p2p-peer-name">{item.peerName} <span class="p2p-peer-id-hint">#{item.peerId.slice(0, 6)}</span></span>
                            <span class="p2p-time-ago">{formatTime(item.timestamp)}</span>
                        </div>
                        <p class="p2p-commit-msg">{item.message}</p>
                    </div>
                </div>

                {#if expandedCommitId === getCommitId(item)}
                    <div class="p2p-diff-section">
                        <div class="p2p-diff-meta">
                            <span class="p2p-mono">#{item.lamport} • {item.peerId.slice(0, 8)}</span>
                        </div>
                        <pre class="p2p-diff-code">
{#if selectedDiff && selectedDiff.length > 0}{JSON.stringify(selectedDiff, null, 2)}{:else}No structural changes found in this commit.{/if}
                        </pre>
                        <div class="p2p-card-actions">
                            <button class="p2p-btn-tertiary sm" on:click={() => checkout(item)}>Checkout This State</button>
                        </div>
                    </div>
                {/if}
            </div>
        {/each}
    </div>

    <button class="p2p-view-full-btn p2p-glass" on:click={() => { if(plugin?.loroService) plugin.loroService.broadcastHistory(); }}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="margin-right: 8px;"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
        View full history
    </button>
</div>

<style>
    .p2p-history-container {
        display: flex;
        flex-direction: column;
        height: 100%;
    }

    .p2p-timeline-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 12px;
    }

    .p2p-timeline {
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    .p2p-history-card {
        padding: 12px;
        position: relative;
        overflow: hidden;
    }

    .p2p-active-marker {
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: 3px;
        background-color: var(--p2p-accent-primary);
    }

    .p2p-card-header {
        display: flex;
        gap: 12px;
        cursor: pointer;
    }

    .p2p-avatar {
        width: 32px;
        height: 32px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 0.75rem;
        font-weight: 700;
        color: var(--p2p-text-secondary);
        background-color: var(--p2p-bg-muted);
        flex-shrink: 0;
    }

    .p2p-commit-info {
        flex: 1;
    }

    .p2p-peer-row {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        margin-bottom: 2px;
    }

    .p2p-peer-name {
        font-size: 0.9rem;
        font-weight: 600;
        color: var(--p2p-text-primary);
        display: flex;
        align-items: center;
        gap: 6px;
    }

    .p2p-peer-id-hint {
        font-family: var(--font-monospace);
        font-size: 0.6rem;
        font-weight: 400;
        color: var(--p2p-text-muted);
        opacity: 0.8;
    }

    .p2p-time-ago {
        font-size: 0.7rem;
        color: var(--p2p-text-muted);
    }

    .p2p-commit-msg {
        font-size: 0.85rem;
        color: var(--p2p-text-secondary);
        margin: 0;
        line-height: 1.4;
    }

    .p2p-diff-section {
        margin-top: 12px;
        padding-top: 12px;
        border-top: 1px solid var(--p2p-border-subtle);
    }

    .p2p-diff-meta {
        margin-bottom: 8px;
    }

    .p2p-diff-code {
        background-color: var(--p2p-bg-base);
        padding: 10px;
        border-radius: var(--p2p-radius-sm);
        font-size: 0.7rem;
        max-height: 200px;
        overflow: auto;
        color: var(--p2p-text-primary);
        margin: 0 0 12px 0;
        white-space: pre-wrap;
        border: 1px solid var(--p2p-border-subtle);
    }

    .p2p-card-actions {
        display: flex;
        justify-content: flex-end;
    }

    .p2p-btn-tertiary.sm {
        padding: 4px 10px;
        font-size: 0.75rem;
        background-color: var(--p2p-bg-muted);
        border: 1px solid var(--p2p-border-subtle);
        border-radius: var(--p2p-radius-sm);
        color: var(--p2p-text-primary);
        cursor: pointer;
    }

    .p2p-view-full-btn {
        margin-top: 16px;
        padding: 10px;
        border: 1px solid var(--p2p-border-subtle);
        color: var(--p2p-text-primary);
        background-color: var(--p2p-bg-surface);
        border-radius: var(--p2p-radius-md);
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 0.85rem;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.2s;
    }

    .p2p-view-full-btn:hover {
        background-color: var(--p2p-bg-muted);
        border-color: var(--p2p-accent-primary);
    }

    .p2p-badge.success {
        background-color: rgba(16, 185, 129, 0.1);
        color: var(--p2p-success);
    }

    .p2p-badge.clickable {
        cursor: pointer;
    }

    .p2p-empty-state {
        text-align: center;
        padding: 2rem;
        color: var(--p2p-text-muted);
        font-size: 0.85rem;
        border: 1px dashed var(--p2p-border-subtle);
        border-radius: var(--p2p-radius-md);
        background-color: var(--p2p-bg-surface);
    }
</style>

