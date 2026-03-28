<script lang="ts">
    import { loroState } from './loroStore';
    import HistoryView from './HistoryView.svelte';
    import RoomView from './RoomView.svelte';
    import NetworkStatus from './NetworkStatus.svelte';

    export let plugin: any;

    // Dummy usages to prevent Svelte-TS preprocessor from stripping imports
    const _l = loroState;
    const _hv = HistoryView;
    const _rv = RoomView;
    const _ns = NetworkStatus;

    let activeTab: 'history' | 'rooms' = 'rooms';

    function setTab(tab: 'history' | 'rooms') {
        activeTab = tab;
    }
</script>

<div class="p2p-sidebar-container">
    <!-- Header: Network Status (Digital Archivist: Floating Glass) -->
    <header class="p2p-header p2p-glass">
        <h1 class="p2p-title">Digital Archivist</h1>
        <NetworkStatus />
    </header>

    <!-- Navigation: Structural Asymmetry (Tabs) -->
    <nav class="p2p-tabs">
        <button 
            class="p2p-tab" 
            class:active={activeTab === 'history'} 
            on:click={() => setTab('history')}
        >
            History
            {#if activeTab === 'history'}
                <div class="p2p-active-bar"></div>
            {/if}
        </button>
        <button 
            class="p2p-tab" 
            class:active={activeTab === 'rooms'} 
            on:click={() => setTab('rooms')}
        >
            Rooms
            {#if activeTab === 'rooms'}
                <div class="p2p-active-bar"></div>
            {/if}
        </button>
    </nav>

    <!-- Main Content: Scrollable View -->
    <main class="p2p-content">
        {#if activeTab === 'history'}
            <HistoryView {plugin} />
        {:else if activeTab === 'rooms'}
            <RoomView />
        {/if}
    </main>

    <!-- Footer: Monospace Debug Info (The Archivist Persona) -->
    <footer class="p2p-footer">
        <div class="p2p-mono">
            Room: {$loroState.roomName || 'Offline'}
        </div>
        <div class="p2p-mono">
            Peers: {$loroState.peers.length}
        </div>
    </footer>
</div>

<style>
    .p2p-sidebar-container {
        display: flex;
        flex-direction: column;
        height: 100%;
        background-color: var(--da-background);
        color: var(--da-on-surface);
        font-family: var(--da-font-sans);
    }

    .p2p-header {
        padding: var(--da-spacing-4);
        display: flex;
        justify-content: space-between;
        align-items: center;
        border-bottom: 1px solid var(--da-outline-ghost);
    }

    .p2p-title {
        font-size: 1.1rem;
        font-weight: 600;
        letter-spacing: -0.02em;
        margin: 0;
        color: var(--da-primary);
    }

    .p2p-tabs {
        display: flex;
        background-color: var(--da-surface-lowest);
        padding: 4px;
        margin: var(--da-spacing-3);
        border-radius: var(--da-radius-md);
        gap: 4px;
    }

    .p2p-tab {
        flex: 1;
        padding: 6px 12px;
        border-radius: var(--da-radius-sm);
        background: transparent;
        border: none;
        color: var(--da-on-surface-variant);
        font-size: 0.85rem;
        cursor: pointer;
        position: relative;
        transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
    }

    .p2p-tab:hover {
        background-color: var(--da-surface-container);
        color: var(--da-on-surface);
    }

    .p2p-tab.active {
        background-color: var(--da-surface-high);
        color: var(--da-primary);
        font-weight: 500;
    }

    .p2p-active-bar {
        position: absolute;
        bottom: 0px;
        left: 50%;
        transform: translateX(-50%);
        width: 12px;
        height: 2px;
        background-color: var(--da-secondary);
        border-radius: 2px;
    }

    .p2p-content {
        flex: 1;
        overflow-y: auto;
        padding: 0 var(--da-spacing-3) var(--da-spacing-4);
    }

    .p2p-footer {
        padding: var(--da-spacing-3);
        background-color: var(--da-surface-lowest);
        border-top: 1px solid var(--da-outline-ghost);
        display: flex;
        justify-content: space-between;
    }

    .p2p-glass {
        background: rgba(var(--da-surface-rgb), 0.8);
        backdrop-filter: blur(8px);
    }

    .p2p-mono {
        font-family: var(--da-font-mono);
        font-size: 0.7rem;
        color: var(--da-on-surface-variant);
        opacity: 0.8;
    }
</style>
