<script lang="ts">
    import { loroState } from '../loroStore';
    
    // Explicitly reference to prevent 'loroState is not defined' warnings during build
    loroState;

    export let plugin: any;
    export let onLeave: () => void = () => {};

    $: peers = $loroState.peers || [];
    $: localPeers = peers.filter(p => p.source === 'local');

    function getInitials(name: string) {
        if (!name) return '?';
        return name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2);
    }
</script>

<div class="p2p-rooms-container">
    <div class="p2p-section-header">
        <span class="p2p-label-sm">Active Channels</span>
        <span class="p2p-badge mint">{peers.length} ONLINE</span>
    </div>

    <!-- Development Room Card (Example/Real) -->
    <div class="p2p-room-card p2p-card">
        <div class="p2p-card-header">
            <div class="p2p-room-info">
                <h4 class="p2p-room-name">{$loroState.roomName || 'Default Vault'}</h4>
                <div class="p2p-room-status">
                    <span class="p2p-status-dot"></span>
                    <span class="p2p-label-sm" style="color: var(--da-secondary)">{peers.length} online</span>
                </div>
            </div>
            <button class="p2p-action-link" on:click={onLeave}>LEAVE</button>
        </div>

        <div class="p2p-peer-avatars">
            {#each peers.slice(0, 5) as peer}
                <div class="p2p-mini-avatar" title={peer.name} style="background-color: var(--da-surface-highest)">
                    {getInitials(peer.name)}
                </div>
            {/each}
            {#if peers.length > 5}
                <div class="p2p-mini-avatar more">+{peers.length - 5}</div>
            {/if}
        </div>
    </div>

    <section class="p2p-peer-group">
        <h3 class="p2p-group-title">Local Network</h3>
        {#if localPeers.length === 0}
            <div class="p2p-empty-state-mini">Searching for local peers...</div>
        {:else}
            <div class="p2p-peer-list">
                {#each localPeers as peer}
                    <div class="p2p-peer-item">
                        <div class="p2p-avatar-sm">{getInitials(peer.name)}</div>
                        <div class="p2p-peer-details">
                            <span class="p2p-peer-name">{peer.name}</span>
                            <span class="p2p-mono xs">{peer.id.slice(0, 8)}</span>
                        </div>
                        {#if peer.isHost}
                            <span class="p2p-badge mint">HOST</span>
                        {/if}
                    </div>
                {/each}
            </div>
        {/if}
    </section>

    <button class="p2p-add-room-btn p2p-btn-tertiary" on:click={() => { if(plugin?.app?.setting) plugin.app.setting.openTabById(plugin.manifest.id); }}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="margin-right: 8px;"><path d="M12 5v14M5 12h14"/></svg>
        Add new room
    </button>
</div>

<style>
    .p2p-rooms-container {
        display: flex;
        flex-direction: column;
        height: 100%;
        gap: 24px;
    }

    .p2p-section-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
    }

    .p2p-room-card {
        padding: 16px;
        border: 1px solid var(--p2p-border-subtle);
    }

    .p2p-card-header {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        margin-bottom: 16px;
    }

    .p2p-room-name {
        font-size: 1rem;
        font-weight: 600;
        margin: 0 0 4px 0;
        color: var(--p2p-text-primary);
    }

    .p2p-room-status {
        display: flex;
        align-items: center;
        gap: 6px;
    }

    .p2p-status-dot {
        width: 6px;
        height: 6px;
        background-color: var(--p2p-success);
        border-radius: 50%;
        box-shadow: 0 0 8px rgba(16, 185, 129, 0.4);
    }

    .p2p-action-link {
        background: transparent;
        border: none;
        color: var(--p2p-error);
        font-size: 0.7rem;
        font-weight: 700;
        letter-spacing: 0.05em;
        cursor: pointer;
        padding: 0;
    }

    .p2p-peer-avatars {
        display: flex;
        margin-left: 4px;
    }

    .p2p-mini-avatar {
        width: 24px;
        height: 24px;
        border-radius: 50%;
        border: 2px solid var(--p2p-bg-surface);
        margin-left: -4px;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 0.6rem;
        font-weight: 700;
        color: var(--p2p-text-secondary);
        background-color: var(--p2p-bg-muted);
    }

    .p2p-mini-avatar.more {
        background-color: var(--p2p-bg-muted);
        color: var(--p2p-text-muted);
    }

    .p2p-group-title {
        font-size: 0.65rem;
        text-transform: uppercase;
        letter-spacing: 0.1em;
        color: var(--p2p-text-muted);
        margin: 0 0 12px 0;
        font-weight: 700;
    }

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
        border-radius: var(--p2p-radius-sm);
        transition: background-color 0.2s;
    }

    .p2p-peer-item:hover {
        background-color: var(--p2p-bg-muted);
    }

    .p2p-avatar-sm {
        width: 24px;
        height: 24px;
        border-radius: 50%;
        background-color: var(--p2p-bg-muted);
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 0.6rem;
        font-weight: 700;
        color: var(--p2p-text-secondary);
    }

    .p2p-peer-details {
        flex: 1;
        display: flex;
        flex-direction: column;
    }

    .p2p-peer-name {
        font-size: 0.85rem;
        color: var(--p2p-text-primary);
    }

    .p2p-mono.xs {
        font-size: 0.6rem;
        color: var(--p2p-text-muted);
        opacity: 0.8;
    }

    .p2p-add-room-btn {
        margin-top: auto;
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        background-color: var(--p2p-bg-surface);
        border: 1px solid var(--p2p-border-subtle);
        color: var(--p2p-text-primary);
        padding: 12px;
        border-radius: var(--p2p-radius-md);
        font-weight: 500;
        cursor: pointer;
        transition: all 0.2s;
    }

    .p2p-add-room-btn:hover {
        background-color: var(--p2p-bg-muted);
        border-color: var(--p2p-accent-primary);
    }

    .p2p-empty-state-mini {
        font-size: 0.75rem;
        color: var(--p2p-text-muted);
        font-style: italic;
    }

    .p2p-badge.success {
        background-color: rgba(16, 185, 129, 0.1);
        color: var(--p2p-success);
    }
</style>

