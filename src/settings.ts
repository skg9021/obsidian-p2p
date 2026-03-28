import { App, PluginSettingTab, Setting, Notice, Platform } from 'obsidian';
import P2PSyncPlugin from './main';
import { logger } from './services/logger.service';
import { QRCodeModal, QRScannerModal, ManualConnectModal } from './ui/qr-modals';

export interface P2PSettings {
    deviceName: string;
    secretKey: string;
    discoveryServer: string;
    mqttUsername: string;
    mqttPassword: string;
    iceServersJSON: string;
    enableLocalSync: boolean;
    localSyncPort: number;
    discoveredLocalAddress: string | null;
    isPrimaryHost: boolean;
    enableQRCodeSetup: boolean;
    enableDebugLogs: boolean;
    debugLevel: 'info' | 'debug' | 'trace';
    enableMqttDiscovery: boolean;
    userColor: string;

    // Mailbox Backend
    mailboxBackend: 'none' | 'firebase' | 'redis';

    // Firebase credentials
    firebaseApiKey: string;
    firebaseProjectId: string;
    firebaseAppId: string;
    firebaseAuthDomain: string;

    // Redis credentials
    redisUrl: string;
    redisToken: string;

    // S3 Settings
    enableS3Sync: boolean;
    enableHumanReadableSnapshots: boolean;
    s3Endpoint: string;
    s3Region: string;
    s3AccessKeyId: string;
    s3SecretAccessKey: string;
    s3BucketName: string;

    trashRetentionDays: number;
    snapshotIntervalMinutes: number;
}

export const DEFAULT_SETTINGS: P2PSettings = {
    deviceName: 'Obsidian-Device-' + Math.floor(Math.random() * 1000),
    secretKey: 'my-secret-key',
    discoveryServer: 'wss://test.mosquitto.org:8081/mqtt',
    mqttUsername: '',
    mqttPassword: '',
    iceServersJSON: '[{"urls":"stun:stun.l.google.com:19302"}]',
    enableLocalSync: false,
    localSyncPort: 8080,
    discoveredLocalAddress: null,
    isPrimaryHost: false,
    enableQRCodeSetup: false,
    enableDebugLogs: false,
    debugLevel: 'info',
    enableMqttDiscovery: false,
    userColor: '#' + Math.floor(Math.random() * 16777215).toString(16).padStart(6, '0'),

    // Mailbox Backend
    mailboxBackend: 'none',

    // Firebase credentials
    firebaseApiKey: '',
    firebaseProjectId: '',
    firebaseAppId: '',
    firebaseAuthDomain: '',

    // Redis credentials
    redisUrl: '',
    redisToken: '',

    // S3 Settings
    enableS3Sync: false,
    enableHumanReadableSnapshots: false,
    s3Endpoint: 'https://s3.us-west-004.backblazeb2.com',
    s3Region: 'us-west-004',
    s3AccessKeyId: '',
    s3SecretAccessKey: '',
    s3BucketName: '',

    trashRetentionDays: 30,
    snapshotIntervalMinutes: 30
}

export class P2PSyncSettingTab extends PluginSettingTab {
    plugin: P2PSyncPlugin;
    private peerListContainer: HTMLElement | null = null;

    constructor(app: App, plugin: P2PSyncPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    updatePeerList() {
        if (this.peerListContainer) {
            this.renderPeerList(this.peerListContainer);
        }
    }

    private renderBadge(container: HTMLElement, text: string, isServer: boolean = false) {
        if (!isServer && text === '') return;
        const badge = container.createEl('span', { text });
        badge.style.display = 'inline-block';
        badge.style.marginLeft = '8px';
        badge.style.padding = '2px 6px';
        badge.style.borderRadius = '4px';
        badge.style.fontSize = '0.8em';
        badge.style.fontWeight = 'bold';
        if (isServer) {
            badge.style.backgroundColor = 'var(--interactive-accent)';
            badge.style.color = 'var(--text-on-accent)';
        } else {
            badge.style.backgroundColor = 'var(--background-modifier-border)';
            badge.style.color = 'var(--text-muted)';
        }
    }

    private renderPeerList(container: HTMLElement) {
        container.empty();

        const loro = this.plugin.loroService;
        const myId = loro.peerId;
        const myPresence = (loro.ephemeral.get(myId) as any) || {};

        // --- Render "You" ---
        const selfContainer = container.createEl('div');
        selfContainer.style.marginBottom = '1.5em';
        selfContainer.style.padding = '1em';
        selfContainer.style.backgroundColor = 'var(--background-secondary)';
        selfContainer.style.borderRadius = '8px';
        selfContainer.style.border = '1px solid var(--background-modifier-border)';

        const selfHeader = selfContainer.createEl('div');
        selfHeader.style.display = 'flex';
        selfHeader.style.alignItems = 'center';

        selfHeader.createEl('span', { text: 'You (This Device)', cls: 'self-peer-title' })
            .style.fontWeight = 'bold';

        if (myPresence.isHost) {
            this.renderBadge(selfHeader, '👑 Server', true);
        }

        const selfDetails = selfContainer.createEl('div');
        selfDetails.style.marginTop = '0.5em';
        selfDetails.style.fontSize = '0.9em';
        selfDetails.style.color = 'var(--text-muted)';

        selfDetails.createEl('div', { text: `Name: ${this.plugin.settings.deviceName}` });
        if (myPresence.ip) {
            const portStr = myPresence.isHost && myPresence.port ? `:${myPresence.port}` : '';
            selfDetails.createEl('div', { text: `IP: ${myPresence.ip}${portStr}` });
        }

        // --- Render Other Peers ---
        const peers = this.plugin.connectedClients;
        if (peers.length === 0) {
            container.createEl('p', { text: 'No peers connected.' });
        } else {
            const localPeers = peers.filter(p => p.source === 'local');
            const internetPeers = peers.filter(p => p.source === 'internet');
            const unknownPeers = peers.filter(p => p.source === 'unknown' || !p.source);

            const renderList = (title: string, peerList: typeof peers) => {
                if (peerList.length === 0) return;
                const isLocal = title.includes('Local Network');
                container.createEl('h4', { text: title });
                const ul = container.createEl('ul');
                peerList.forEach(p => {
                    const li = ul.createEl('li');
                    li.style.display = 'flex';
                    li.style.alignItems = 'center';
                    li.style.marginBottom = '4px';

                    // Get presence info from EphemeralStore for this peer
                    const presence = (loro.ephemeral.get(p.id) as any) || {};

                    if (presence.ip) {
                        const portStr = presence.isHost && presence.port && isLocal ? `:${presence.port}` : '';
                        li.createEl('span', { text: `${presence.name || p.id} — ${presence.ip}${portStr}` });
                    } else {
                        li.createEl('span', { text: presence.name || p.id });
                    }

                    if (presence.isHost) {
                        this.renderBadge(li, '👑 Server', true);
                    }

                    const actions = li.createEl('div');
                    actions.style.marginLeft = 'auto';
                    actions.style.display = 'flex';
                    actions.style.gap = '8px';

                    const reqBtn = actions.createEl('button', { text: '📥 Req Config', cls: 'mod-cta' });
                    reqBtn.style.padding = '2px 8px';
                    reqBtn.style.fontSize = '0.8em';
                    reqBtn.onclick = () => {
                        this.plugin.requestConfigFromPeer(p.id);
                    };

                    const shareBtn = actions.createEl('button', { text: '📤 Share Config' });
                    shareBtn.style.padding = '2px 8px';
                    shareBtn.style.fontSize = '0.8em';
                    shareBtn.onclick = () => {
                        this.plugin.shareConfigWithPeer(p.id);
                    };
                });
            };

            renderList('🏠 Local Network', localPeers);
            renderList('🌐 Internet (MQTT)', internetPeers);
            renderList('❓ Unknown', unknownPeers);
        }
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl('h2', { text: 'P2P Sync Settings (Loro)' });

        new Setting(containerEl)
            .setName('Device Name')
            .setDesc('Unique name for this device in the P2P network')
            .addText(text => text
                .setPlaceholder('Enter device name')
                .setValue(this.plugin.settings.deviceName)
                .onChange(async (value) => {
                    this.plugin.settings.deviceName = value;
                    await this.plugin.saveSettingsDebounced();
                    this.plugin.loroService.updatePresence({ name: value });
                }));

        new Setting(containerEl)
            .setName('Secret Key')
            .setDesc('Shared secret for encryption and discovery')
            .addText(text => text
                .setPlaceholder('Enter secret key')
                .setValue(this.plugin.settings.secretKey)
                .onChange(async (value) => {
                    this.plugin.settings.secretKey = value;
                    await this.plugin.saveSettingsDebounced();
                }));

        new Setting(containerEl)
            .setName('User Color')
            .setDesc('Color used for your live cursor')
            .addColorPicker(color => color
                .setValue(this.plugin.settings.userColor)
                .onChange(async (value) => {
                    this.plugin.settings.userColor = value;
                    await this.plugin.saveSettingsDebounced();
                    this.plugin.loroService.updatePresence({ color: value });
                }));

        // ─── Peer List ───
        this.peerListContainer = containerEl.createEl('div');
        this.renderPeerList(this.peerListContainer);

        // ─── Local Network ───
        containerEl.createEl('h3', { text: 'Local Network' });

        new Setting(containerEl)
            .setName('Enable Local Network Sync')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableLocalSync)
                .onChange(async (value) => {
                    this.plugin.settings.enableLocalSync = value;
                    await this.plugin.saveSettingsDebounced();
                    this.plugin.reloadLocalStrategy();
                    this.display();
                }));

        if (this.plugin.settings.enableLocalSync) {
            new Setting(containerEl)
                .setName('Connect Manually')
                .addButton(button => button
                    .setButtonText('Enter IP')
                    .onClick(() => {
                        new ManualConnectModal(this.app, this.plugin).open();
                    }));
        }

        // ─── Internet (MQTT) ───
        containerEl.createEl('h3', { text: 'Internet (MQTT)' });

        new Setting(containerEl)
            .setName('Enable MQTT Discovery')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableMqttDiscovery)
                .onChange(async (value) => {
                    this.plugin.settings.enableMqttDiscovery = value;
                    await this.plugin.saveSettings();
                    if (value) {
                        await this.plugin.reloadMqttStrategy();
                    } else {
                        this.plugin.loroService.providerManager.disconnectStrategy('mqtt');
                    }
                    this.display();
                }));

        // ─── S3/B2 Warm Layer ───
        containerEl.createEl('h3', { text: 'S3 Backup' });

        new Setting(containerEl)
            .setName('Enable S3 Sync')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableS3Sync)
                .onChange(async (value) => {
                    this.plugin.settings.enableS3Sync = value;
                    await this.plugin.saveSettingsDebounced();
                    this.display();
                }));
    }
}