<script lang="ts">
    import { loroState } from './loroStore';
    const _ = loroState;
    import { PeerInfo } from '../services/p2p-types';

    // Group peers by source
    $: peers = $loroState.peers;
    $: localPeers = peers.filter(p => p.source === 'local');
    $: internetPeers = peers.filter(p => p.source === 'internet');
</script>

<div class="p2p-room-view">
    <section class="p2p-peer-group">
        <h3 class="p2p-group-title">Local Network</h3>
        {#if localPeers.length === 0}
            <p class="p2p-empty-state">No local peers detected.</p>
        {:else}
            <div class="p2p-peer-list">
                {#each localPeers as peer}
                    <div class="p2p-peer-card">
                        <div class="p2p-peer-info">
                            <span class="p2p-peer-name">{peer.name || 'Unknown'}</span>
                            <span class="p2p-mono">{peer.id.slice(0, 8)}...</span>
                        </div>
                        <div class="p2p-peer-metadata">
                            {#if peer.isHost}
                                <span class="p2p-badge server">SERVER</span>
                            {/if}
                            <span class="p2p-mono">LAN</span>
                        </div>
                    </div>
                {/each}
            </div>
        {/if}
    </section>

    <section class="p2p-peer-group">
        <h3 class="p2p-group-title">Cloud Mesh (MQTT)</h3>
        {#if internetPeers.length === 0}
            <p class="p2p-empty-state">No internet peers detected.</p>
        {:else}
            <div class="p2p-peer-list">
                {#each internetPeers as peer}
                    <div class="p2p-peer-card">
                        <div class="p2p-peer-info">
                            <span class="p2p-peer-name">{peer.name || 'Unknown'}</span>
                            <span class="p2p-mono">{peer.id.slice(0, 8)}...</span>
                        </div>
                        <div class="p2p-peer-metadata">
                            <span class="p2p-mono">WAN</span>
                        </div>
                    </div>
                {/each}
            </div>
        {/if}
    </section>
</div>

<style>
    .p2p-room-view {
        display: flex;
        flex-direction: column;
        gap: var(--da-spacing-4);
        padding-top: var(--da-spacing-3);
    }

    .p2p-group-title {
        font-size: 0.7rem;
        text-transform: uppercase;
        letter-spacing: 0.1em;
        color: var(--da-on-surface-variant);
        margin: 0 0 var(--da-spacing-3) 0;
        font-weight: 700;
    }

    .p2p-peer-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    .p2p-peer-card {
        background-color: var(--da-surface-container);
        padding: var(--da-spacing-3);
        border-radius: var(--da-radius-md);
        display: flex;
        justify-content: space-between;
        align-items: center;
        transition: transform 0.2s ease, background-color 0.2s ease;
        position: relative;
    }

    .p2p-peer-card:hover {
        background-color: var(--da-surface-high);
        transform: translateX(4px);
    }

    .p2p-peer-card::before {
        content: '';
        position: absolute;
        left: 0;
        top: 20%;
        bottom: 20%;
        width: 2px;
        background-color: var(--da-secondary);
        opacity: 0;
        transition: opacity 0.2s ease;
    }

    .p2p-peer-card:hover::before {
        opacity: 1;
    }

    .p2p-peer-info {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    .p2p-peer-name {
        font-size: 0.9rem;
        font-weight: 500;
        color: var(--da-on-surface);
    }

    .p2p-peer-metadata {
        display: flex;
        align-items: center;
        gap: 8px;
    }

    .p2p-badge {
        padding: 2px 6px;
        border-radius: 4px;
        font-size: 0.65rem;
        font-weight: 700;
    }

    .p2p-badge.server {
        background-color: var(--da-secondary-container);
        color: var(--da-secondary);
    }

    .p2p-empty-state {
        font-size: 0.8rem;
        color: var(--da-on-surface-variant);
        font-style: italic;
        margin: 0;
    }
</style>
