<script lang="ts">
    import { loroState } from '../loroStore';

    // Explicitly reference to prevent 'loroState is not defined' warnings during build
    loroState;

    $: status = $loroState.status;
    $: isSyncing = $loroState.isSyncing;
    $: roomName = $loroState.roomName || 'Offline';

<script lang="ts">
    import { loroState } from '../loroStore';

    // Explicitly reference to prevent 'loroState is not defined' warnings during build
    loroState;

    $: status = $loroState.status;
    $: isSyncing = $loroState.isSyncing;
    $: roomName = $loroState.roomName || 'Offline';

    const statusColors = {
        'connected': 'var(--p2p-success)',
        'connecting': 'var(--p2p-warning)',
        'disconnected': 'var(--p2p-text-muted)',
        'error': 'var(--p2p-error)'
    };
</script>

<div class="p2p-status-bar">
    <div class="p2p-status-left">
        <span class="p2p-label-xs muted">TRACE:</span>
        <span class="p2p-mono xs">Root > {roomName}</span>
    </div>

    <div class="p2p-status-right">
        <div class="p2p-status-item">
            <div class="p2p-indicator-dot" 
                 class:pulse={isSyncing} 
                 style="background-color: {statusColors[status] || statusColors.disconnected}"></div>
            <span class="p2p-label-xs">{status}</span>
        </div>
        <div class="p2p-status-divider"></div>
        <div class="p2p-status-item">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="var(--p2p-success)" stroke-width="3" style="margin-right: 4px;"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
            <span class="p2p-label-xs">E2EE ACTIVE</span>
        </div>
    </div>
</div>

<style>
    .p2p-status-bar {
        display: flex;
        justify-content: space-between;
        align-items: center;
        width: 100%;
    }

    .p2p-status-left {
        display: flex;
        align-items: center;
        gap: 6px;
        overflow: hidden;
        white-space: nowrap;
    }

    .p2p-status-right {
        display: flex;
        align-items: center;
        gap: 12px;
    }

    .p2p-status-item {
        display: flex;
        align-items: center;
        gap: 6px;
    }

    .p2p-status-divider {
        width: 1px;
        height: 10px;
        background-color: var(--p2p-border-subtle);
    }

    .p2p-indicator-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
    }

    .pulse {
        animation: pulse-ring 1.5s cubic-bezier(0.215, 0.61, 0.355, 1) infinite;
    }

    @keyframes pulse-ring {
        0% { transform: scale(.85); opacity: 1; }
        50% { transform: scale(1.2); opacity: 0.5; }
        100% { transform: scale(.85); opacity: 1; }
    }

    .p2p-label-xs {
        font-size: 0.6rem;
        font-weight: 700;
        letter-spacing: 0.05em;
        text-transform: uppercase;
        color: var(--p2p-text-primary);
    }

    .p2p-label-xs.muted {
        color: var(--p2p-text-muted);
    }

    .p2p-mono.xs {
        font-size: 0.6rem;
        color: var(--p2p-text-muted);
    }
</style>

