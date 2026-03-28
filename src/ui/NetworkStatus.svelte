<script lang="ts">
    import { loroState } from './loroStore';
    const _ = loroState;

    $: status = $loroState.status;
    $: isSyncing = $loroState.isSyncing;

    const statusColors = {
        'connected': 'var(--da-secondary)',
        'connecting': 'var(--da-tertiary)',
        'disconnected': 'var(--da-outline)',
        'error': 'var(--da-error)'
    };
</script>

<div class="p2p-status-pill">
    <div class="p2p-indicator" 
         class:syncing={isSyncing} 
         style:background-color={statusColors[status] || statusColors.disconnected}
    ></div>
    <span class="p2p-mono">{status.charAt(0).toUpperCase() + status.slice(1)}</span>
</div>

<style>
    .p2p-status-pill {
        display: flex;
        align-items: center;
        gap: 8px;
        background-color: var(--da-surface-highest);
        padding: 4px 10px;
        border-radius: 20px;
        border: 1px solid var(--da-outline-ghost);
    }

    .p2p-indicator {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        transition: background-color 0.3s ease;
    }

    .syncing {
        animation: pulse 1.5s infinite;
    }

    @keyframes pulse {
        0% { transform: scale(1); opacity: 1; }
        50% { transform: scale(1.4); opacity: 0.5; }
        100% { transform: scale(1); opacity: 1; }
    }

    .p2p-mono {
        font-size: 0.75rem;
        font-weight: 500;
        color: var(--da-on-surface);
        text-transform: uppercase;
        letter-spacing: 0.05em;
    }
</style>
