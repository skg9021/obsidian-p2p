<script lang="ts">
    import { loroState } from './loroStore';
    const _ = loroState;
    import type P2PSyncPlugin from '../main';

    export let plugin: P2PSyncPlugin | undefined;

    $: history = $loroState.history || [];
    $: isDetached = $loroState.isDetached;

    let expandedCommitId: string | null = null;
    let selectedDiff: any[] | null = null;

    function formatTime(ts: number) {
        return new Date(ts).toLocaleString([], { dateStyle: 'short', timeStyle: 'medium' });
    }

    function getCommitId(item: any) {
        return `${item.peerId}-${item.lamport}`;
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
            // Diff from empty array or deps to this commit's frontiers
            selectedDiff = plugin.loroService.getDiff(item.deps, item.frontiers);
        }
    }

    async function checkout(item: any) {
        if (plugin?.loroService) {
            await plugin.loroService.checkout(item.frontiers);
        }
    }

    async function returnToPresent() {
        if (plugin?.loroService) {
            await plugin.loroService.checkoutToLatest();
        }
    }

    function manualRefresh() {
        if (plugin?.loroService) {
             // trigger update manually
            (plugin.loroService as any).broadcastHistory();
        }
    }
</script>

<div class="p2p-history-view">
    <header class="p2p-view-header">
        <h3 class="p2p-view-title">{isDetached ? 'Viewing Past' : 'Vault Timeline'}</h3>
        <div style="display: flex; gap: 8px;">
            {#if isDetached}
                <button class="p2p-da-btn primary" title="Return to Present" on:click|stopPropagation={returnToPresent}>
                    Restore Present
                </button>
            {/if}
            <button class="p2p-refresh-btn" aria-label="Refresh" on:click={manualRefresh}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>
            </button>
        </div>
    </header>

    <div class="p2p-timeline">
        {#if history.length === 0}
            <div class="p2p-empty-state">No synchronization history available yet.</div>
        {/if}
        {#each history as item}
            <div class="p2p-timeline-item">
                <div class="p2p-timeline-line"></div>
                <!-- svelte-ignore a11y-click-events-have-key-events -->
                <div class="p2p-commit-card"
                     class:expanded={expandedCommitId === getCommitId(item)}
                     on:click={() => toggleDiff(item)}
                     role="button" tabindex="0">
                    <div class="p2p-commit-header">
                        <span class="p2p-peer-tag">{item.peerName}</span>
                        <span class="p2p-mono">{formatTime(item.timestamp)}</span>
                    </div>
                    <div class="p2p-commit-body">
                        <p class="p2p-commit-msg">{item.message}</p>
                        <div class="p2p-mono p2p-peer-id">#{item.lamport} • {item.peerId.slice(0, 8)}</div>
                    </div>

                    <!-- Expansion Area for Diffs -->
                    {#if expandedCommitId === getCommitId(item)}
                        <div class="p2p-diff-viewer" on:click|stopPropagation>
                            <h4 class="p2p-diff-title">Commit Log Details (Advanced)</h4>
                            {#if selectedDiff && selectedDiff.length > 0}
                                <pre class="p2p-diff-code">{JSON.stringify(selectedDiff, null, 2)}</pre>
                            {:else}
                                <p class="p2p-mono" style="opacity: 0.5;">No structural diff detected (or empty commit).</p>
                            {/if}
                            
                            <div class="p2p-commit-actions">
                                <button class="p2p-da-btn tertiary" on:click|stopPropagation={() => checkout(item)}>
                                    Checkout version
                                </button>
                            </div>
                        </div>
                    {/if}
                </div>
            </div>
        {/each}
    </div>
</div>

<style>
    .p2p-history-view {
        display: flex;
        flex-direction: column;
        gap: var(--da-spacing-4);
        padding-top: var(--da-spacing-3);
    }

    .p2p-view-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: var(--da-spacing-3);
    }

    .p2p-view-title {
        font-size: 0.7rem;
        text-transform: uppercase;
        letter-spacing: 0.1em;
        color: var(--da-on-surface-variant);
        margin: 0;
        font-weight: 700;
    }

    .p2p-refresh-btn {
        background: transparent;
        border: none;
        color: var(--da-on-surface-variant);
        cursor: pointer;
        padding: 4px;
        border-radius: 4px;
        display: flex;
        align-items: center;
        justify-content: center;
    }

    .p2p-refresh-btn:hover {
        background-color: var(--da-surface-container);
        color: var(--da-primary);
    }

    .p2p-empty-state {
        font-size: 0.8rem;
        color: var(--da-on-surface-variant);
        font-style: italic;
        padding: 1rem;
        text-align: center;
    }

    .p2p-timeline {
        display: flex;
        flex-direction: column;
        gap: 0;
    }

    .p2p-timeline-item {
        display: flex;
        gap: 16px;
        position: relative;
    }

    .p2p-timeline-line {
        width: 1px;
        background-color: var(--da-outline-ghost);
        position: relative;
        margin-left: 4px;
    }

    .p2p-timeline-line::after {
        content: '';
        position: absolute;
        top: 12px;
        left: -3px;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background-color: var(--da-surface-highest);
        border: 1px solid var(--da-outline);
    }

    .p2p-timeline-item:first-child .p2p-timeline-line::after {
        background-color: var(--da-secondary);
        border-color: var(--da-secondary);
    }

    .p2p-commit-card {
        flex: 1;
        background-color: var(--da-surface-container);
        border-radius: var(--da-radius-md);
        padding: var(--da-spacing-3);
        margin-bottom: var(--da-spacing-4);
        transition: transform 0.2s ease, background-color 0.2s ease;
        cursor: pointer;
    }

    .p2p-commit-card:hover {
        background-color: var(--da-surface-high);
    }
    
    .p2p-commit-card.expanded {
        border: 1px solid var(--da-outline-ghost);
        background-color: var(--da-surface-highest);
    }

    .p2p-commit-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 8px;
    }

    .p2p-peer-tag {
        font-size: 0.8rem;
        font-weight: 600;
        color: var(--da-primary);
    }

    .p2p-commit-msg {
        font-size: 0.85rem;
        margin: 0 0 4px 0;
        color: var(--da-on-surface);
        word-break: break-word;
    }

    .p2p-peer-id {
        font-size: 0.7rem;
        opacity: 0.6;
    }

    .p2p-diff-viewer {
        margin-top: 12px;
        padding-top: 12px;
        border-top: 1px dashed var(--da-outline-ghost);
        cursor: default;
    }

    .p2p-diff-title {
        font-size: 0.7rem;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: var(--da-on-surface-variant);
        margin: 0 0 8px 0;
    }

    .p2p-diff-code {
        font-family: var(--da-font-mono);
        font-size: 0.7rem;
        background-color: var(--da-surface-lowest);
        padding: 8px;
        border-radius: 4px;
        color: var(--da-on-surface);
        overflow-x: auto;
        max-height: 200px;
        overflow-y: auto;
        border: 1px solid var(--da-outline-ghost);
        white-space: pre-wrap;
    }

    .p2p-commit-actions {
        margin-top: 12px;
        display: flex;
        justify-content: flex-end;
    }

    .p2p-da-btn {
        background-color: var(--da-surface-lowest);
        border: 1px solid var(--da-outline-ghost);
        color: var(--da-on-surface);
        padding: 4px 10px;
        border-radius: var(--da-radius-sm);
        font-size: 0.75rem;
        cursor: pointer;
        transition: all 0.2s ease;
    }

    .p2p-da-btn:hover {
        background-color: var(--da-surface-highest);
        border-color: var(--da-primary);
    }

    .p2p-da-btn.primary {
        background-color: var(--da-primary-container, var(--da-secondary));
        color: var(--da-on-primary-container, white);
        border: none;
        font-weight: 600;
    }
</style>
