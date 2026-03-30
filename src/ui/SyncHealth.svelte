<script lang="ts">
    import { onMount } from 'svelte';
    import { loroState } from './loroStore';

    export let plugin: any;

    let metrics: any = null;
    let interval: any;

    function update() {
        if (plugin?.loroService) {
            metrics = (plugin.loroService as any).getSyncMetrics();
        }
    }

    onMount(() => {
        update();
        interval = setInterval(update, 3000);
        return () => clearInterval(interval);
    });

    function formatSize(bytes: number) {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }
</script>

{#if metrics}
<div class="p2p-health-card p2p-glass">
    <div class="p2p-health-header">
        <span class="p2p-health-title">SYNC HEALTH</span>
        <div class="p2p-status-dot" class:online={metrics.peers > 0}></div>
    </div>

    <div class="p2p-health-grid">
        <div class="p2p-health-item">
            <span class="p2p-label">METADATA DOC</span>
            <span class="p2p-value">{formatSize(metrics.mainDocSize)}</span>
        </div>
        <div class="p2p-health-item">
            <span class="p2p-label">OFFLOADED NOTES</span>
            <span class="p2p-value">{metrics.offloadedNotes}</span>
        </div>
        <div class="p2p-health-item">
            <span class="p2p-label">ASSETSSynced</span>
            <span class="p2p-value">{metrics.assets}</span>
        </div>
        <div class="p2p-health-item">
            <span class="p2p-label">SYNC STATE</span>
            <span class="p2p-value status" class:warn={metrics.isDetached}>
                {metrics.isDetached ? 'DETACHED' : 'LIVE'}
            </span>
        </div>
    </div>

    {#if metrics.inlineNotes > 0}
    <div class="p2p-health-warning">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
        <span>{metrics.inlineNotes} notes are not offloaded yet</span>
    </div>
    {/if}
</div>
{/if}

<style>
    .p2p-health-card {
        padding: var(--da-spacing-3);
        margin-bottom: var(--da-spacing-4);
        border: 1px solid var(--da-outline-ghost);
        border-radius: var(--da-radius-md);
    }

    .p2p-health-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: var(--da-spacing-3);
    }

    .p2p-health-title {
        font-family: var(--da-font-mono);
        font-size: 0.7rem;
        font-weight: 700;
        letter-spacing: 0.1em;
        color: var(--da-on-surface-variant);
    }

    .p2p-status-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background-color: var(--da-error);
        box-shadow: 0 0 8px var(--da-error);
    }

    .p2p-status-dot.online {
        background-color: var(--da-success);
        box-shadow: 0 0 8px var(--da-success);
    }

    .p2p-health-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
    }

    .p2p-health-item {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    .p2p-label {
        font-size: 0.6rem;
        font-weight: 600;
        color: var(--da-on-surface-variant);
        opacity: 0.7;
    }

    .p2p-value {
        font-family: var(--da-font-mono);
        font-size: 0.75rem;
        font-weight: 500;
        color: var(--da-on-surface);
    }

    .p2p-value.status {
        color: var(--da-success);
    }

    .p2p-value.status.warn {
        color: var(--da-warning);
    }

    .p2p-health-warning {
        margin-top: 10px;
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 0.65rem;
        color: var(--da-warning);
        background-color: rgba(var(--da-warning-rgb), 0.1);
        padding: 4px 8px;
        border-radius: 4px;
    }
</style>
