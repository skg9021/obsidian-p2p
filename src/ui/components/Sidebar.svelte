<script lang="ts">
    import { loroState } from '../loroStore';
    import HistoryView from './HistoryView.svelte';
    import RoomView from './RoomView.svelte';
    import NetworkStatus from './NetworkStatus.svelte';
    import SyncHealth from './SyncHealth.svelte';

    export let plugin: any;

    let activeTab: 'history' | 'rooms' = 'history';

    function setTab(tab: 'history' | 'rooms') {
        activeTab = tab;
    }

    function refreshHistory() {
        if (plugin?.loroService) {
            (plugin.loroService as any).broadcastHistory();
        }
    }

    function openSettings() {
        if (plugin?.app?.setting) {
            (plugin.app as any).setting.openTabById(plugin.manifest.id);
        }
    }

    function leaveRoom() {
        if (plugin?.loroService) {
            (plugin.loroService as any).leaveRoom();
        }
    }
    // Workaround to retain components
    [HistoryView, RoomView, NetworkStatus, SyncHealth];
</script>

<div class="p2p-sidebar-container">
    <!-- Header: P2P COLLABORATION (Structural Asymmetry) -->
    <header class="p2p-header">
        <div class="p2p-header-top">
            <h1 class="p2p-display-md p2p-brand">P2P COLLABORATION</h1>
            <div class="p2p-header-actions">
                <button class="p2p-icon-btn" title="Refresh" on:click={refreshHistory}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>
                </button>
                <button class="p2p-icon-btn" title="Settings" on:click={openSettings}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-2 2 2 2 0 01-2-2v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83 0 2 2 0 010-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 01-2-2 2 2 0 012-2h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 010-2.83 2 2 0 01-2.83 0l-.06.06a1.65 1.65 0 00-1.82.33 1.65 1.65 0 00-1-1.51V3a2 2 0 012-2 2 2 0 012 2v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 0 2 2 0 010 2.83l-.06.06a1.65 1.65 0 00-.33 1.82 1.65 1.65 0 001.51 1H21a2 2 0 012 2 2 2 0 01-2 2h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
                </button>
            </div>
        </div>
        <nav class="p2p-tabs-container">
            <button class="p2p-tab-pill" class:active={activeTab === 'history'} on:click={() => setTab('history')}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="margin-right: 6px;"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                History
                {#if activeTab === 'history'}
                    <div class="p2p-active-indicator"></div>
                {/if}
            </button>
            <button class="p2p-tab-pill" class:active={activeTab === 'rooms'} on:click={() => setTab('rooms')}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="margin-right: 6px;"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>
                Rooms
                {#if activeTab === 'rooms'}
                    <div class="p2p-active-indicator"></div>
                {/if}
            </button>
        </nav>
    </header>

    <!-- Content: No borders, tonal shift -->
    <main class="p2p-main">
        <SyncHealth {plugin} />
        
        {#if activeTab === 'history'}
            <HistoryView {plugin} />
        {:else if activeTab === 'rooms'}
            <RoomView {plugin} onLeave={leaveRoom} />
        {/if}
    </main>

    <footer class="p2p-footer p2p-glass">
        <NetworkStatus />
    </footer>
</div>

<style>
    .p2p-sidebar-container {
        background-color: var(--p2p-bg-base);
        display: flex;
        flex-direction: column;
        height: 100%;
        overflow: hidden;
    }

    .p2p-header {
        padding: var(--p2p-spacing-base) var(--p2p-spacing-base) 8px;
        background-color: var(--p2p-bg-surface);
        border-bottom: 1px solid var(--p2p-border-subtle);
    }

    .p2p-header-top {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 16px;
    }

    .p2p-brand {
        color: var(--p2p-text-primary);
        margin: 0;
    }

    .p2p-header-actions {
        display: flex;
        gap: 8px;
    }

    .p2p-icon-btn {
        background: transparent;
        border: none;
        color: var(--p2p-text-secondary);
        padding: 4px;
        cursor: pointer;
        opacity: 0.8;
        transition: all 0.2s;
        border-radius: var(--p2p-radius-sm);
    }

    .p2p-icon-btn:hover {
        opacity: 1;
        color: var(--p2p-accent-primary);
        background-color: var(--p2p-bg-muted);
    }

    .p2p-tabs-container {
        display: flex;
        gap: 4px;
    }

    .p2p-tab-pill {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 10px;
        background: transparent;
        border: none;
        color: var(--p2p-text-secondary);
        font-size: 0.85rem;
        font-weight: 500;
        cursor: pointer;
        position: relative;
        transition: all 0.2s;
        border-radius: var(--p2p-radius-md);
    }

    .p2p-tab-pill:hover {
        color: var(--p2p-text-primary);
        background-color: var(--p2p-bg-muted);
    }

    .p2p-tab-pill.active {
        color: var(--p2p-accent-primary);
        background-color: var(--p2p-bg-muted);
    }

    .p2p-active-indicator {
        position: absolute;
        bottom: 4px;
        left: 25%;
        right: 25%;
        height: 2px;
        background-color: var(--p2p-accent-primary);
        border-radius: 2px;
    }

    .p2p-main {
        flex: 1;
        overflow-y: auto;
        padding: var(--p2p-spacing-base);
        background-color: var(--p2p-bg-base);
    }

    .p2p-footer {
        padding: 12px var(--p2p-spacing-base);
        border-top: 1px solid var(--p2p-border-subtle);
        background-color: var(--p2p-bg-surface);
    }
</style>

