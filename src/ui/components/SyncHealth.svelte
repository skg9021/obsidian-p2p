<script lang="ts">
    import { onMount } from 'svelte';
    import { loroState } from '../loroStore';
    import { Notice } from 'obsidian';

    // Explicitly reference to prevent 'loroState is not defined' warnings during build
    loroState;

    export let plugin: any;

    $: peers = $loroState.peers;
    $: activeTransfers = $loroState.activeTransfers;
    $: conflicts = $loroState.conflicts;
    $: isSyncing = $loroState.isSyncing;

    let metrics: any = null;
    let interval: any;

    function update() {
        if (plugin?.loroService) {
            metrics = (plugin.loroService as any).getSyncMetrics(peers.length);
        }
    }

    onMount(() => {
        update();
        interval = setInterval(update, 3000);
        return () => clearInterval(interval);
    });

    async function openFile(path: string) {
        const file = plugin.app.vault.getAbstractFileByPath(path);
        if (file) {
            const leaf = plugin.app.workspace.getLeaf(false);
            await leaf.openFile(file as any);
        } else {
            new Notice('File not found matching path: ' + path);
        }
    }

    function formatSize(bytes: number) {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }
</script>

<div class="p2p-dashboard">
    {#if metrics}
    <div class="p2p-section">
        <div class="p2p-section-header">
            <span class="p2p-section-title">CORE REGISTRY</span>
            <div class="p2p-status-dot" class:online={peers.length > 0}></div>
        </div>
        <div class="p2p-health-grid">
            <div class="p2p-health-item">
                <span class="p2p-label">METADATA</span>
                <span class="p2p-value">{formatSize(metrics.mainDocSize)}</span>
            </div>
            <div class="p2p-health-item">
                <span class="p2p-label">VAULT NODES</span>
                <span class="p2p-value">{metrics.totalNodes}</span>
            </div>
            <div class="p2p-health-item">
                <span class="p2p-label">OFFLOADED</span>
                <span class="p2p-value">{metrics.offloadedNotes}</span>
            </div>
            <div class="p2p-health-item">
                <span class="p2p-label">ASSETS</span>
                <span class="p2p-value">{metrics.assets}</span>
            </div>
        </div>
    </div>
    {/if}

    <!-- Active Transfers -->
    {#if activeTransfers.length > 0}
    <div class="p2p-section">
        <div class="p2p-section-header">
            <span class="p2p-section-title">ACTIVE TRANSFERS</span>
            <span class="p2p-count-pill">{activeTransfers.length}</span>
        </div>
        <div class="p2p-transfer-list">
            {#each activeTransfers as transfer}
            <div class="p2p-transfer-item">
                <div class="p2p-transfer-meta">
                    <span class="p2p-filename truncated">{transfer.filename}</span>
                    <span class="p2p-percent">{transfer.progress}%</span>
                </div>
                <div class="p2p-progress-bg">
                    <div class="p2p-progress-fill" style="width: {transfer.progress}%"></div>
                </div>
            </div>
            {/each}
        </div>
    </div>
    {/if}

    <!-- Conflicts Resolver -->
    {#if conflicts.length > 0}
    <div class="p2p-section warn">
        <div class="p2p-section-header">
            <span class="p2p-section-title warn">CONFLICTS DETECTED</span>
            <span class="p2p-count-pill warn">{conflicts.length}</span>
        </div>
        <div class="p2p-conflict-list">
            {#each conflicts as conflict}
            <div class="p2p-conflict-item" on:click={() => openFile(conflict.path)}>
                <span class="p2p-filename truncated">{conflict.filename}</span>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
            </div>
            {/each}
        </div>
    </div>
    {/if}

    <!-- Network Peers -->
    <div class="p2p-section">
        <div class="p2p-section-header">
            <span class="p2p-section-title">NETWORK PEERS</span>
            <span class="p2p-count-pill">{peers.length}</span>
        </div>
        <div class="p2p-peer-list">
            {#if peers.length === 0}
                <div class="p2p-empty-state">Searching for peers...</div>
            {:else}
                {#each peers as peer}
                <div class="p2p-peer-item">
                    <div class="p2p-peer-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                    </div>
                    <div class="p2p-peer-info">
                        <span class="p2p-peer-name">{peer.name}</span>
                        <span class="p2p-peer-meta">{peer.source === 'local' ? 'LAN' : 'Cloud'} • {peer.id.slice(0, 6)}</span>
                    </div>
                    {#if peer.isHost}
                        <span class="p2p-host-badge">HOST</span>
                    {/if}
                </div>
                {/each}
            {/if}
        </div>
    </div>
</div>

<style>
    .p2p-dashboard {
        display: flex;
        flex-direction: column;
        gap: var(--da-spacing-6);
        padding: var(--da-spacing-2);
    }

    .p2p-section {
        background: var(--da-surface-overlay);
        border: 1px solid var(--da-outline-ghost);
        border-radius: var(--da-radius-lg);
        padding: var(--da-spacing-4);
    }

    .p2p-section.warn {
        border-color: var(--da-warning);
        background: rgba(var(--da-warning-rgb), 0.05);
    }

    .p2p-section-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: var(--da-spacing-4);
    }

    .p2p-section-title {
        font-family: var(--da-font-mono);
        font-size: 0.65rem;
        font-weight: 800;
        letter-spacing: 0.15em;
        text-transform: uppercase;
        color: var(--da-on-surface-variant);
    }

    .p2p-section-title.warn {
        color: var(--da-warning);
    }

    .p2p-count-pill {
        background: var(--da-secondary-container);
        color: var(--da-on-secondary-container);
        font-size: 0.6rem;
        font-weight: 700;
        padding: 2px 8px;
        border-radius: 10px;
    }

    .p2p-count-pill.warn {
        background: var(--da-warning);
        color: var(--da-on-warning);
    }

    .p2p-health-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 12px;
    }

    .p2p-health-item {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    .p2p-label {
        font-size: 0.55rem;
        font-weight: 600;
        text-transform: uppercase;
        color: var(--da-on-surface-variant);
        opacity: 0.6;
    }

    .p2p-value {
        font-family: var(--da-font-mono);
        font-size: 0.8rem;
        font-weight: 600;
        color: var(--da-on-surface);
    }

    .p2p-status-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background-color: var(--da-outline);
    }

    .p2p-status-dot.online {
        background-color: var(--da-success);
        box-shadow: 0 0 8px var(--da-success);
    }

    /* Transfers */
    .p2p-transfer-list {
        display: flex;
        flex-direction: column;
        gap: 12px;
    }

    .p2p-transfer-item {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }

    .p2p-transfer-meta {
        display: flex;
        justify-content: space-between;
        font-size: 0.7rem;
    }

    .truncated {
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 80%;
    }

    .p2p-progress-bg {
        height: 4px;
        background: var(--da-outline-ghost);
        border-radius: 2px;
        overflow: hidden;
    }

    .p2p-progress-fill {
        height: 100%;
        background: var(--da-primary);
        transition: width 0.3s ease;
    }

    /* Conflicts */
    .p2p-conflict-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    .p2p-conflict-item {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 6px 10px;
        background: rgba(var(--da-warning-rgb), 0.1);
        border-radius: var(--da-radius-md);
        font-size: 0.7rem;
        cursor: pointer;
    }

    .p2p-conflict-item:hover {
        background: rgba(var(--da-warning-rgb), 0.2);
    }

    /* Peers */
    .p2p-peer-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    .p2p-peer-item {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px;
        border-radius: var(--da-radius-md);
    }

    .p2p-peer-icon {
        width: 28px;
        height: 28px;
        display: flex;
        align-items: center;
        justify-content: center;
        background: var(--da-surface-variant);
        border-radius: 50%;
        color: var(--da-primary);
    }

    .p2p-peer-info {
        display: flex;
        flex-direction: column;
        flex: 1;
    }

    .p2p-peer-name {
        font-size: 0.8rem;
        font-weight: 600;
    }

    .p2p-peer-meta {
        font-size: 0.6rem;
        color: var(--da-on-surface-variant);
        opacity: 0.7;
    }

    .p2p-host-badge {
        font-size: 0.5rem;
        font-weight: 800;
        background: var(--da-tertiary);
        color: var(--da-on-tertiary);
        padding: 1px 4px;
        border-radius: 3px;
    }

    .p2p-empty-state {
        font-size: 0.7rem;
        color: var(--da-on-surface-variant);
        opacity: 0.5;
        text-align: center;
        padding: 20px 0;
    }
</style>
