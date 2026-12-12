import { App, PluginSettingTab, Setting, Notice, Platform } from 'obsidian';
import type P2PSyncPlugin from './main';
import { logger } from './utils/logger';
import { P2PSettings, DEFAULT_SETTINGS, ENABLE_QR_FUNCTIONALITY, LocalNetworkMode } from './settings-types';
import { LoroIdentityManager } from './core/engine/loro-identity-manager';

export { P2PSettings, DEFAULT_SETTINGS, ENABLE_QR_FUNCTIONALITY, LocalNetworkMode };

export class P2PSyncSettingTab extends PluginSettingTab {
    plugin: P2PSyncPlugin;
    private peerListContainer: HTMLElement | null = null;
    private networkStatusContainer: HTMLElement | null = null;

    constructor(app: App, plugin: P2PSyncPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    /** Update only the Connected Peers section without rebuilding the entire settings page */
    updatePeerList() {
        if (this.peerListContainer) {
            this.renderPeerList(this.peerListContainer);
        }
        if (this.networkStatusContainer) {
            this.renderNetworkStatus(this.networkStatusContainer);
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

    private renderNetworkStatus(container: HTMLElement) {
        container.empty();
        if (!this.plugin.networkManager) return;

        this.plugin.networkManager.getAdapters().forEach(adapter => {
            const status = adapter.getStatus();
            const id = adapter.id;
            const row = container.createEl('div', { cls: 'network-status-row' });
            row.style.display = 'flex';
            row.style.alignItems = 'center';
            row.style.marginBottom = '8px';
            row.style.fontSize = '0.9em';

            const name = id === 'local' ? '🏠 Local Network' : '🌐 Internet (MQTT)';
            const nameEl = row.createEl('span', { text: `${name}: ` });
            nameEl.style.fontWeight = 'bold';
            nameEl.style.marginRight = '8px';

            const statusEl = row.createEl('span', { text: status.toUpperCase() });
            statusEl.style.padding = '2px 8px';
            statusEl.style.borderRadius = '12px';
            statusEl.style.fontSize = '0.85em';
            statusEl.style.fontWeight = '600';

            // Status colors
            switch (status) {
                case 'connected':
                    statusEl.style.backgroundColor = 'rgba(76, 175, 80, 0.2)';
                    statusEl.style.color = '#4caf50';
                    break;
                case 'connecting':
                    statusEl.style.backgroundColor = 'rgba(255, 152, 0, 0.2)';
                    statusEl.style.color = '#ff9800';
                    break;
                case 'error':
                    statusEl.style.backgroundColor = 'rgba(244, 67, 54, 0.2)';
                    statusEl.style.color = '#f44336';
                    break;
                default:
                    statusEl.style.backgroundColor = 'var(--background-modifier-border)';
                    statusEl.style.color = 'var(--text-muted)';
            }
        });
    }

    private renderPeerList(container: HTMLElement) {
        container.empty();

        // --- Render "You" (Local Device) ---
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

        const myAwareness = (this.plugin.loroService && this.plugin.loroService.doc) ? (this.plugin.loroService.ephemeral.get(this.plugin.loroService.doc.peerIdStr) as any) : {};
        if (myAwareness?.isHost) {
            this.renderBadge(selfHeader, '👑 Server', true);
        }

        const selfDetails = selfContainer.createEl('div');
        selfDetails.style.marginTop = '0.5em';
        selfDetails.style.fontSize = '0.9em';
        selfDetails.style.color = 'var(--text-muted)';

        const peerId = LoroIdentityManager.getOrCreatePeerId();
        const stableName = LoroIdentityManager.getOrCreateDeviceName(this.plugin.settings.deviceName);

        selfDetails.createEl('div', { text: `Stable Peer ID: ${peerId}` });
        selfDetails.createEl('div', { text: `Network Name: ${stableName}` });

        if (myAwareness?.ip) {
            const portStr = myAwareness.isHost && myAwareness.port ? `:${myAwareness.port}` : '';
            selfDetails.createEl('div', { text: `IP: ${myAwareness.ip}${portStr}` });
        }

        // --- Render Other Peers ---
        const peers = (this.plugin.networkManager) ? this.plugin.networkManager.getPeers() : [];
        logger.debug('[Connected Client Rendering] Peers:', JSON.stringify(peers));
        if (peers.length === 0) {
            container.createEl('p', { text: 'No peers connected.' });
        } else {
            const localPeers = peers.filter(p => p.adapterId === 'local');
            const internetPeers = peers.filter(p => p.adapterId === 'mqtt' || p.adapterId === 'webrtc');

            const renderList = (title: string, peerList: typeof peers) => {
                if (peerList.length === 0) return;
                container.createEl('h4', { text: title });
                const ul = container.createEl('ul');
                peerList.forEach(p => {
                    const li = ul.createEl('li');
                    li.style.display = 'flex';
                    li.style.alignItems = 'center';
                    li.style.marginBottom = '4px';

                    const name = this.plugin.bootstrapper?.presence?.getPeerName(p.peerId) || 'Unknown';
                    li.createEl('span', { text: name });

                    // --- Config Sharing Actions ---
                    const actions = li.createEl('div');
                    actions.style.marginLeft = 'auto';
                    actions.style.display = 'flex';
                    actions.style.gap = '8px';

                    const reqBtn = actions.createEl('button', { text: '📥 Req Config', cls: 'mod-cta' });
                    reqBtn.style.padding = '2px 8px';
                    reqBtn.style.fontSize = '0.8em';
                    reqBtn.onclick = () => {
                        this.plugin.requestConfigFromPeer(p.peerId);
                    };

                    const shareBtn = actions.createEl('button', { text: '📤 Share Config' });
                    shareBtn.style.padding = '2px 8px';
                    shareBtn.style.fontSize = '0.8em';
                    shareBtn.onclick = () => {
                        this.plugin.shareConfigWithPeer(p.peerId);
                    };
                });
            };

            renderList('🏠 Local Network', localPeers);
            renderList('🌐 Internet / WebRTC', internetPeers);
        }
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();

        // ─── General ─────────────────────────────────────────────
        containerEl.createEl('h2', { text: 'P2P Sync Settings' });
        containerEl.createEl('div', { text: `Version: ${this.plugin.manifest.version}`, cls: 'setting-item-description' })
            .style.marginBottom = '2em';

        // ─── Local Peer Identity ─────────────────────────────────
        containerEl.createEl('h3', { text: 'Local Peer Identity' });

        new Setting(containerEl)
            .setName('Stable Peer ID')
            .setDesc('Globally unique identifier for this device (tied to this device/browser)')
            .addText(text => text
                .setValue(LoroIdentityManager.getOrCreatePeerId())
                .setDisabled(true)
            );

        new Setting(containerEl)
            .setName('Device Name')
            .setDesc('Unique name for this device in the P2P network')
            .addText(text => text
                .setPlaceholder('Enter device name')
                .setValue(this.plugin.settings.deviceName)
                .onChange(async (value) => {
                    this.plugin.settings.deviceName = value;
                    LoroIdentityManager.setDeviceName(value);
                    await this.plugin.saveSettingsDebounced();
                    if (this.plugin.loroService && this.plugin.loroService.doc) {
                        try {
                            const current = this.plugin.loroService.ephemeral.get(this.plugin.loroService.doc.peerIdStr) as any;
                            this.plugin.loroService.ephemeral.set(this.plugin.loroService.doc.peerIdStr, { ...current, name: value });
                        } catch (e) { }
                    }
                }));

        new Setting(containerEl)
            .setName('Secret Key')
            .setDesc('Shared secret for encryption and discovery (must be same on all devices)')
            .addText(text => text
                .setPlaceholder('Enter secret key')
                .setValue(this.plugin.settings.secretKey)
                .onChange(async (value) => {
                    this.plugin.settings.secretKey = value;
                    await this.plugin.saveSettingsDebounced();
                }));

        new Setting(containerEl)
            .setName('Max Sync File Size (MB)')
            .setDesc('Files larger than this limit will not be indexed or synced. Prevents main-thread lag with large media.')
            .addText(text => text
                .setPlaceholder('10')
                .setValue(String(this.plugin.settings.maxSyncFileSize))
                .onChange(async (value) => {
                    this.plugin.settings.maxSyncFileSize = Number(value) || 10;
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
                    if (this.plugin.loroService && this.plugin.loroService.doc) {
                        try {
                            const current = this.plugin.loroService.ephemeral.get(this.plugin.loroService.doc.peerIdStr) as any;
                            this.plugin.loroService.ephemeral.set(this.plugin.loroService.doc.peerIdStr, { ...current, color: value });
                        } catch (e) { }
                    }
                }));

        new Setting(containerEl)
            .setName('Sync Delta Frequency (ms)')
            .setDesc('How often to broadcast changes to peers. Lower is faster but more network intensive. Default: 1000ms.')
            .addSlider(slider => slider
                .setLimits(500, 5000, 100)
                .setValue(this.plugin.settings.syncDeltaFrequency)
                .onChange(async (value) => {
                    this.plugin.settings.syncDeltaFrequency = value;
                    await this.plugin.saveSettings();
                })
            );

        // ─── Local Network ───────────────────────────────────────
        containerEl.createEl('h3', { text: 'Local Network' });

        new Setting(containerEl)
            .setName('Enable Local Network Sync')
            .setDesc('Enable local Wi-Fi / LAN P2P synchronization')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableLocalSync)
                .onChange(async (value) => {
                    this.plugin.settings.enableLocalSync = value;
                    if (!value) {
                        this.plugin.settings.localNetworkMode = 'off';
                    } else if (this.plugin.settings.localNetworkMode === 'off') {
                        this.plugin.settings.localNetworkMode = 'auto';
                    }
                    await this.plugin.saveSettingsDebounced();
                    await this.plugin.reloadLocalStrategy();
                    this.display();
                }));

        if (this.plugin.settings.enableLocalSync) {
            new Setting(containerEl)
                .setName('Local Network Mode')
                .setDesc('Select how this device participates in the local network')
                .addDropdown(dropdown => dropdown
                    .addOption('off', 'Off')
                    .addOption('auto', 'Auto (LAN Discovery)')
                    .addOption('server', 'Server Mode (Host)')
                    .addOption('client', 'Client Mode (Manual IP)')
                    .setValue(this.plugin.settings.localNetworkMode || 'off')
                    .onChange(async (value: LocalNetworkMode) => {
                        this.plugin.settings.localNetworkMode = value;
                        await this.plugin.saveSettingsDebounced();
                        await this.plugin.reloadLocalStrategy();
                        this.display();
                    }));

            const mode = this.plugin.settings.localNetworkMode;

            if (mode === 'auto') {
                if (Platform.isMobile) {
                    const warnEl = containerEl.createEl('p', { cls: 'setting-item-description' });
                    warnEl.style.color = 'var(--text-error, #ff5555)';
                    warnEl.style.fontWeight = 'bold';
                    warnEl.style.marginBottom = '1.5em';
                    warnEl.innerHTML = '⚠️ Automatic LAN Discovery does not work correctly on mobile due to how Obsidian is packaged on mobile OSes. Please switch to <strong>Client Mode</strong> as a local server cannot be spawned.';
                } else {
                    new Setting(containerEl)
                        .setName('Fallback Sync Port')
                        .setDesc('Port to use if this device is elevated to host')
                        .addText(text => text
                            .setPlaceholder('3030')
                            .setValue(String(this.plugin.settings.localSyncPort || 3030))
                            .onChange(async (value) => {
                                this.plugin.settings.localSyncPort = Number(value) || 3030;
                                await this.plugin.saveSettingsDebounced();
                                this.plugin.reloadLocalStrategyDebounced();
                            }));
                }
            } else if (mode === 'server') {
                if (Platform.isMobile) {
                    const errEl = containerEl.createEl('p', { cls: 'setting-item-description' });
                    errEl.style.color = 'var(--text-error, #ff5555)';
                    errEl.style.fontWeight = 'bold';
                    errEl.style.marginBottom = '1.5em';
                    errEl.innerHTML = '❌ Server Mode is unavailable on mobile: Local signaling server cannot be spawned locally due to limitations of how Obsidian is packaged on mobile OSes.';
                } else {
                    const ipSetting = new Setting(containerEl)
                        .setName('Host IP Address')
                        .setDesc('Loading your local IP address...');

                    if (this.plugin.localServer) {
                        this.plugin.localServer.getLocalIPs().then(ips => {
                            if (ips.length > 0) {
                                ipSetting.setDesc(`${ips.join(', ')}`);
                            } else {
                                ipSetting.setDesc('Could not detect local IP.');
                            }
                        });
                    } else {
                        ipSetting.setDesc('Local Server not initialized.');
                    }

                    new Setting(containerEl)
                        .setName('Sync Port')
                        .setDesc('Port to use for local network connections')
                        .addText(text => text
                            .setPlaceholder('3030')
                            .setValue(String(this.plugin.settings.localSyncPort || 3030))
                            .onChange(async (value) => {
                                this.plugin.settings.localSyncPort = Number(value) || 3030;
                                await this.plugin.saveSettingsDebounced();
                                this.plugin.reloadLocalStrategyDebounced();
                            }));
                }
            } else if (mode === 'client') {
                new Setting(containerEl)
                    .setName('Server IP Address')
                    .setDesc('IP address of the host server (e.g. 192.168.1.100)')
                    .addText(text => text
                        .setPlaceholder('192.168.1.100')
                        .setValue(this.plugin.settings.manualServerAddress || '')
                        .onChange(async (value) => {
                            this.plugin.settings.manualServerAddress = value.trim();
                            await this.plugin.saveSettingsDebounced();
                            this.plugin.reloadLocalStrategyDebounced();
                        }));

                new Setting(containerEl)
                    .setName('Server Port')
                    .setDesc('Port of the host server (e.g. 3030)')
                    .addText(text => text
                        .setPlaceholder('3030')
                        .setValue(String(this.plugin.settings.manualServerPort || 3030))
                        .onChange(async (value) => {
                            this.plugin.settings.manualServerPort = Number(value) || 3030;
                            await this.plugin.saveSettingsDebounced();
                            this.plugin.reloadLocalStrategyDebounced();
                        }));
            }

            if (ENABLE_QR_FUNCTIONALITY) {
                if (!Platform.isMobile) {
                    new Setting(containerEl)
                        .setName('Show Connection QR Code')
                        .setDesc('Display a QR code for mobile devices to quickly connect to this desktop')
                        .addButton(button => button
                            .setButtonText('Show QR')
                            .onClick(async () => {
                                const { QRCodeModal } = await import('./ui/qr-modals');
                                new QRCodeModal(this.app, this.plugin).open();
                            }));
                } else {
                    new Setting(containerEl)
                        .setName('Scan Connection QR Code')
                        .setDesc('Scan a desktop QR code to instantly connect')
                        .addButton(button => button
                            .setButtonText('Scan QR')
                            .setCta()
                            .onClick(async () => {
                                const { QRScannerModal } = await import('./ui/qr-modals');
                                new QRScannerModal(this.app, this.plugin).open();
                            }));
                }
            }
        }

        // ─── Internet (MQTT) ─────────────────────────────────────
        containerEl.createEl('h3', { text: 'Internet (MQTT)' });

        new Setting(containerEl)
            .setName('Enable MQTT Discovery')
            .setDesc('Connect to an MQTT broker for peer discovery over the internet')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableMqttDiscovery)
                .onChange(async (value) => {
                    this.plugin.settings.enableMqttDiscovery = value;
                    await this.plugin.saveSettings();
                    // this.plugin.disconnect(); // Don't disconnect everyone!
                    if (value) {
                        await this.plugin.reloadMqttStrategy();
                    } else {
                        await this.plugin.networkManager?.getAdapter('mqtt')?.disconnect();
                    }
                    this.display();
                }));

        if (this.plugin.settings.enableMqttDiscovery) {
            new Setting(containerEl)
                .setName('MQTT Broker URL')
                .setDesc('WebSocket URL for MQTT broker (must end with /mqtt)')
                .addText(text => text
                    .setPlaceholder('wss://test.mosquitto.org:8081/mqtt')
                    .setValue(this.plugin.settings.discoveryServer)
                    .onChange(async (value) => {
                        this.plugin.settings.discoveryServer = value;
                        await this.plugin.saveSettingsDebounced();
                        this.plugin.reloadMqttStrategy();
                    }));

            new Setting(containerEl)
                .setName('MQTT Username')
                .setDesc('Optional — leave empty for public brokers')
                .addText(text => text
                    .setPlaceholder('username')
                    .setValue(this.plugin.settings.mqttUsername)
                    .onChange(async (value) => {
                        this.plugin.settings.mqttUsername = value;
                        await this.plugin.saveSettingsDebounced();
                        this.plugin.reloadMqttStrategy();
                    }));

            new Setting(containerEl)
                .setName('MQTT Password')
                .setDesc('Optional — leave empty for public brokers')
                .addText(text => {
                    text.inputEl.type = 'password';
                    text.setPlaceholder('password')
                        .setValue(this.plugin.settings.mqttPassword)
                        .onChange(async (value) => {
                            this.plugin.settings.mqttPassword = value;
                            await this.plugin.saveSettingsDebounced();
                            this.plugin.reloadMqttStrategy();
                        });
                });

            new Setting(containerEl)
                .setName('Connect to Broker')
                .setDesc('Apply the above settings and connect to the MQTT broker')
                .addButton(button => button
                    .setButtonText('Connect')
                    .setCta()
                    .onClick(async () => {
                        button.setButtonText('Connecting...');
                        button.setDisabled(true);
                        await this.plugin.reloadMqttStrategy();
                        button.setButtonText('Connect');
                        button.setDisabled(false);
                    }));
        }

        new Setting(containerEl)
            .setName('ICE Servers (JSON)')
            .setDesc('STUN/TURN servers for WebRTC NAT traversal')
            .addTextArea(text => text
                .setPlaceholder('[{"urls":"stun:stun.l.google.com:19302"}]')
                .setValue(this.plugin.settings.iceServersJSON)
                .onChange(async (value) => {
                    this.plugin.settings.iceServersJSON = value;
                    await this.plugin.saveSettingsDebounced();
                }));

        // ─── Tiered Storage ───────────────────────────────────────
        containerEl.createEl('h3', { text: 'Tiered Storage (Beta)' });

        // ── Mailbox Backend Selector ──
        containerEl.createEl('p', { text: 'Choose a Mailbox Backend for batched offline catch-up sync. Only one can be active at a time.' });

        new Setting(containerEl)
            .setName('Mailbox Backend')
            .setDesc('Select which backend to use for batched delta storage (or none for pure P2P)')
            .addDropdown(dropdown => dropdown
                .addOption('none', 'None (P2P only)')
                .addOption('firebase', 'Firebase')
                .addOption('redis', 'Upstash Redis')
                .setValue(this.plugin.settings.mailboxBackend)
                .onChange(async (value: 'none' | 'firebase' | 'redis') => {
                    this.plugin.settings.mailboxBackend = value;
                    await this.plugin.saveSettingsDebounced();
                    this.display();
                }));

        // ── Firebase Credentials (conditional) ──
        if (this.plugin.settings.mailboxBackend === 'firebase') {
            new Setting(containerEl)
                .setName('Firebase API Key')
                .addText(text => text
                    .setPlaceholder('Enter Firebase API Key')
                    .setValue(this.plugin.settings.firebaseApiKey)
                    .onChange(async (value) => {
                        this.plugin.settings.firebaseApiKey = value;
                        await this.plugin.saveSettingsDebounced();
                    }));

            new Setting(containerEl)
                .setName('Firebase Project ID')
                .addText(text => text
                    .setPlaceholder('Enter Firebase Project ID')
                    .setValue(this.plugin.settings.firebaseProjectId)
                    .onChange(async (value) => {
                        this.plugin.settings.firebaseProjectId = value;
                        await this.plugin.saveSettingsDebounced();
                    }));

            new Setting(containerEl)
                .setName('Firebase App ID')
                .addText(text => text
                    .setPlaceholder('Enter Firebase App ID')
                    .setValue(this.plugin.settings.firebaseAppId)
                    .onChange(async (value) => {
                        this.plugin.settings.firebaseAppId = value;
                        await this.plugin.saveSettingsDebounced();
                    }));

            new Setting(containerEl)
                .setName('Firebase Auth Domain')
                .addText(text => text
                    .setPlaceholder('Enter Firebase Auth Domain')
                    .setValue(this.plugin.settings.firebaseAuthDomain)
                    .onChange(async (value) => {
                        this.plugin.settings.firebaseAuthDomain = value;
                        await this.plugin.saveSettingsDebounced();
                    }));

            new Setting(containerEl)
                .setName('Test Firebase Connection')
                .setDesc('Verify that the provided Firebase credentials are correct and working')
                .addButton(button => button
                    .setButtonText('Test Connection')
                    .onClick(async () => {
                        button.setButtonText('Testing...').setDisabled(true);
                        try {
                            const { FirebaseSyncService } = await import('./adapters/network/firebase-sync.service');
                            const tempService = new FirebaseSyncService(
                                this.plugin.settings.firebaseProjectId,
                                this.plugin.settings.firebaseApiKey,
                                this.plugin.settings.firebaseAuthDomain,
                                this.plugin.settings.firebaseAppId,
                                this.plugin.settings.secretKey,
                                async (input) => this.plugin.security.hashString(input)
                            );
                            if (tempService.testConnection) {
                                await tempService.testConnection();
                                new Notice('Firebase connection successful! ✅');
                            }
                        } catch (e: any) {
                            new Notice(`Firebase Error: ${e.message}`);
                        } finally {
                            button.setButtonText('Test Connection').setDisabled(false);
                        }
                    }));
        }

        // ── Redis Credentials (conditional) ──
        if (this.plugin.settings.mailboxBackend === 'redis') {
            new Setting(containerEl)
                .setName('Upstash Redis REST URL')
                .setDesc('The HTTPS REST URL from your Upstash Redis database')
                .addText(text => text
                    .setPlaceholder('https://xyz-abc.upstash.io')
                    .setValue(this.plugin.settings.redisUrl)
                    .onChange(async (value) => {
                        this.plugin.settings.redisUrl = value;
                        await this.plugin.saveSettingsDebounced();
                    }));

            new Setting(containerEl)
                .setName('Upstash Redis REST Token')
                .setDesc('The REST Token from your Upstash Redis database')
                .addText(text => {
                    text.inputEl.type = 'password';
                    text.setPlaceholder('Enter Upstash REST Token')
                        .setValue(this.plugin.settings.redisToken)
                        .onChange(async (value) => {
                            this.plugin.settings.redisToken = value;
                            await this.plugin.saveSettingsDebounced();
                        });
                });

            new Setting(containerEl)
                .setName('Test Redis Connection')
                .setDesc('Verify that the Upstash Redis credentials are correct and reachable')
                .addButton(button => button
                    .setButtonText('Test Connection')
                    .onClick(async () => {
                        button.setButtonText('Testing...').setDisabled(true);
                        try {
                            const { RedisSyncService } = await import('./adapters/network/upstash-redis-sync.service');
                            const { UpstashRestTransport } = await import('./adapters/network/redis-transport');
                            const transport = new UpstashRestTransport(this.plugin.settings.redisUrl, this.plugin.settings.redisToken);
                            const tempService = new RedisSyncService(transport, this.plugin.settings.secretKey, this.plugin.security);

                            if (tempService.testConnection) {
                                await tempService.testConnection();
                                new Notice('Redis connection successful! ✅');
                            }
                        } catch (e: any) {
                            new Notice(`Redis Error: ${e.message}`);
                        } finally {
                            button.setButtonText('Test Connection').setDisabled(false);
                        }
                    }));
        }

        new Setting(containerEl)
            .setName('Trash Retention Period (Days)')
            .setDesc('Number of days before soft-deleted files are permanently removed from Firebase/S3')
            .addText(text => text
                .setPlaceholder('30')
                .setValue(String(this.plugin.settings.trashRetentionDays))
                .onChange(async (value) => {
                    const parsed = Number(value);
                    if (!isNaN(parsed)) {
                        this.plugin.settings.trashRetentionDays = parsed;
                        await this.plugin.saveSettingsDebounced();
                    }
                }));

        new Setting(containerEl)
            .setName('S3 Snapshot Interval (Minutes)')
            .setDesc('How often the elected Leader should upload the full state to S3')
            .addText(text => text
                .setPlaceholder('30')
                .setValue(String(this.plugin.settings.snapshotIntervalMinutes))
                .onChange(async (value) => {
                    const parsed = Number(value);
                    if (!isNaN(parsed)) {
                        this.plugin.settings.snapshotIntervalMinutes = parsed;
                        await this.plugin.saveSettingsDebounced();
                        if (this.plugin.s3Sync) {
                            await this.plugin.s3Sync.reconfigure();
                        }
                    }
                }));

        containerEl.createEl('h3', { text: 'MD Offloading & Performance' });

        new Setting(containerEl)
            .setName('High Availability (Aggressive Replication)')
            .setDesc('Background-download all note blobs even if not opened. Ensures durability if S3 is not used.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableAggressiveReplication)
                .onChange(async (value) => {
                    this.plugin.settings.enableAggressiveReplication = value;
                    await this.plugin.saveSettingsDebounced();
                }));

        new Setting(containerEl)
            .setName('Max Note Docs in RAM')
            .setDesc('Limits how many active Loro history objects are kept in memory (LRU). Prevents RAM bloat.')
            .addSlider(slider => slider
                .setLimits(1, 50, 1)
                .setValue(this.plugin.settings.maxLruNoteDocs)
                .setDynamicTooltip()
                .onChange(async (value) => {
                    this.plugin.settings.maxLruNoteDocs = value;
                    await this.plugin.saveSettingsDebounced();
                }));

        // ─── S3/B2 Warm Layer Settings ───────────────────────────

        containerEl.createEl('p', { text: 'Configure S3-compatible storage for Durable Snapshots and Binary Assets.' });

        new Setting(containerEl)
            .setName('Enable S3 Sync')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableS3Sync)
                .onChange(async (value) => {
                    this.plugin.settings.enableS3Sync = value;
                    await this.plugin.saveSettingsDebounced();
                    if (this.plugin.s3Sync) {
                        await this.plugin.s3Sync.reconfigure();
                    }
                    this.display();
                }));

        if (this.plugin.settings.enableS3Sync) {
            new Setting(containerEl)
                .setName('Enable Human-Readable Snapshots')
                .setDesc('Periodically upload literal markdown files to S3 for easy browsing and emergency recovery.')
                .addToggle(toggle => toggle
                    .setValue(this.plugin.settings.enableHumanReadableSnapshots)
                    .onChange(async (value) => {
                        this.plugin.settings.enableHumanReadableSnapshots = value;
                        await this.plugin.saveSettingsDebounced();
                    }));
        }

        const s3DetailsContainer = containerEl.createEl('details');
        s3DetailsContainer.style.marginTop = '1em';
        s3DetailsContainer.style.marginBottom = '2em';
        s3DetailsContainer.style.padding = '1em';
        s3DetailsContainer.style.border = '1px solid var(--background-modifier-border)';
        s3DetailsContainer.style.borderRadius = 'var(--radius-s)';

        const s3Summary = s3DetailsContainer.createEl('summary');
        s3Summary.textContent = 'S3 Connection Details';
        s3Summary.style.cursor = 'pointer';
        s3Summary.style.fontWeight = 'bold';
        s3Summary.style.outline = 'none';

        const s3Inner = s3DetailsContainer.createEl('div');
        s3Inner.style.marginTop = '1em';

        if (this.plugin.settings.enableS3Sync) {
            s3DetailsContainer.setAttribute('open', '');
        } else {
            s3DetailsContainer.style.opacity = '0.5';
            s3DetailsContainer.style.pointerEvents = 'none';
        }

        new Setting(s3Inner)
            .setName('S3 Endpoint URL')
            .addText(text => text
                .setPlaceholder('https://s3.us-west-004.backblazeb2.com')
                .setValue(this.plugin.settings.s3Endpoint)
                .onChange(async (value) => {
                    this.plugin.settings.s3Endpoint = value;
                    await this.plugin.saveSettingsDebounced();
                }));

        new Setting(s3Inner)
            .setName('S3 Region')
            .addText(text => text
                .setPlaceholder('us-west-004')
                .setValue(this.plugin.settings.s3Region)
                .onChange(async (value) => {
                    this.plugin.settings.s3Region = value;
                    await this.plugin.saveSettingsDebounced();
                }));

        let accessKeyInputEl: HTMLInputElement;
        new Setting(s3Inner)
            .setName('S3 Access Key ID')
            .addText(text => {
                text.inputEl.type = 'password';
                accessKeyInputEl = text.inputEl;
                text.setPlaceholder('Enter Access Key')
                    .setValue(this.plugin.settings.s3AccessKeyId)
                    .onChange(async (value) => {
                        this.plugin.settings.s3AccessKeyId = value;
                        await this.plugin.saveSettingsDebounced();
                    });
            })
            .addExtraButton(button => button
                .setIcon('eye')
                .setTooltip('Toggle visibility')
                .onClick(() => {
                    if (accessKeyInputEl.type === 'password') {
                        accessKeyInputEl.type = 'text';
                        button.setIcon('eye-off');
                    } else {
                        accessKeyInputEl.type = 'password';
                        button.setIcon('eye');
                    }
                }));

        let secretKeyInputEl: HTMLInputElement;
        new Setting(s3Inner)
            .setName('S3 Secret Access Key')
            .addText(text => {
                text.inputEl.type = 'password';
                secretKeyInputEl = text.inputEl;
                text.setPlaceholder('Enter Secret Key')
                    .setValue(this.plugin.settings.s3SecretAccessKey)
                    .onChange(async (value) => {
                        this.plugin.settings.s3SecretAccessKey = value;
                        await this.plugin.saveSettingsDebounced();
                    });
            })
            .addExtraButton(button => button
                .setIcon('eye')
                .setTooltip('Toggle visibility')
                .onClick(() => {
                    if (secretKeyInputEl.type === 'password') {
                        secretKeyInputEl.type = 'text';
                        button.setIcon('eye-off');
                    } else {
                        secretKeyInputEl.type = 'password';
                        button.setIcon('eye');
                    }
                }));

        new Setting(s3Inner)
            .setName('S3 Bucket Name')
            .addText(text => text
                .setPlaceholder('my-obsidian-vaults')
                .setValue(this.plugin.settings.s3BucketName)
                .onChange(async (value) => {
                    this.plugin.settings.s3BucketName = value;
                    await this.plugin.saveSettingsDebounced();
                }));

        new Setting(s3Inner)
            .setName('Test S3 Connection')
            .setDesc('Verify that S3 coordinates and permissions are correct')
            .addButton(button => button
                .setButtonText('Test Connection')
                .onClick(async () => {
                    button.setButtonText('Testing...').setDisabled(true);
                    try {
                        const { S3Client, ListObjectsV2Command } = await import('@aws-sdk/client-s3');
                        const { ObsidianHttpHandler } = await import('./utils/obsidian-http-handler');

                        const client = new S3Client({
                            endpoint: this.plugin.settings.s3Endpoint,
                            region: this.plugin.settings.s3Region || 'us-east-1',
                            credentials: {
                                accessKeyId: this.plugin.settings.s3AccessKeyId,
                                secretAccessKey: this.plugin.settings.s3SecretAccessKey,
                            },
                            forcePathStyle: true,
                            requestHandler: new ObsidianHttpHandler() as any
                        });

                        await client.send(new ListObjectsV2Command({
                            Bucket: this.plugin.settings.s3BucketName,
                            MaxKeys: 1
                        }));

                        new Notice('S3 connection successful! ✅');
                    } catch (e: any) {
                        new Notice(`S3 Error: ${e.message}`);
                    } finally {
                        button.setButtonText('Test Connection').setDisabled(false);
                    }
                }));

        new Setting(s3Inner)
            .setName('Push Snapshot Now')
            .setDesc('Manually upload the current Y.Doc state to S3')
            .addButton(button => button
                .setButtonText('Push Snapshot')
                .onClick(async () => {
                    button.setButtonText('Pushing...').setDisabled(true);
                    try {
                        if (!this.plugin.s3Sync) {
                            throw new Error('S3 Sync Service is not initialized. Enable S3 Sync and reload.');
                        }
                        await this.plugin.s3Sync.performPeriodicSnapshot(true);
                        new Notice('S3 snapshot pushed successfully! ✅');
                    } catch (e: any) {
                        new Notice(`S3 Push Error: ${e.message}`);
                    } finally {
                        button.setButtonText('Push Snapshot').setDisabled(false);
                    }
                }));

        // ─── Network Status ──────────────────────────────────────
        containerEl.createEl('h3', { text: 'Network Status' });
        this.networkStatusContainer = containerEl.createEl('div', { cls: 'network-status-container' });
        this.renderNetworkStatus(this.networkStatusContainer);

        // ─── Connected Peers ─────────────────────────────────────
        containerEl.createEl('h3', { text: 'Connected Peers' });
        this.peerListContainer = containerEl.createEl('div', { cls: 'connected-clients-list' });
        this.renderPeerList(this.peerListContainer);

        // ─── Debug & Advanced ────────────────────────────────────
        containerEl.createEl('h3', { text: 'Debug & Advanced' });

        // Client ID (Loro Peer ID) — read-only
        const clientId = this.plugin.loroService?.doc?.peerIdStr;
        new Setting(containerEl)
            .setName('Client ID')
            .setDesc('Loro CRDT peer ID (unique per session)')
            .addText(text => {
                text.setValue(clientId != null ? String(clientId) : 'N/A')
                    .setDisabled(true);
                text.inputEl.style.opacity = '0.7';
            });

        // Peer ID (WebRTC signaling ID) — read-only
        let peerId = 'N/A';
        try {
            // selfId is only available when the mqtt-patched module is loaded
            const { selfId } = require('./mqtt-patched');
            if (selfId) peerId = selfId;
        } catch { /* N/A */ }
        new Setting(containerEl)
            .setName('Peer ID')
            .setDesc('WebRTC signaling peer ID (used for P2P discovery)')
            .addText(text => {
                text.setValue(peerId)
                    .setDisabled(true);
                text.inputEl.style.opacity = '0.7';
            });

        new Setting(containerEl)
            .setName('Enable Debug Logs')
            .setDesc('Log verbose status messages to the developer console')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableDebugLogs)
                .onChange(async (value) => {
                    this.plugin.settings.enableDebugLogs = value;
                    await this.plugin.saveSettingsDebounced();
                    this.display(); // Re-render to show/hide level
                }));

        if (this.plugin.settings.enableDebugLogs) {
            new Setting(containerEl)
                .setName('Debug Level')
                .setDesc('Control the verbosity of debug logs')
                .addDropdown(dropdown => dropdown
                    .addOption('info', 'Info (Basic)')
                    .addOption('debug', 'Debug (Detailed)')
                    .addOption('trace', 'Trace (Verbose)')
                    .setValue(this.plugin.settings.debugLevel)
                    .onChange(async (value: 'info' | 'debug' | 'trace') => {
                        this.plugin.settings.debugLevel = value;
                        await this.plugin.saveSettingsDebounced();
                    }));
        }

        new Setting(containerEl)
            .setName('Reconnect All')
            .setDesc('Disconnect and reconnect all P2P connections')
            .addButton(button => button
                .setButtonText('Reconnect')
                .onClick(() => {
                    this.plugin.initializeP2P();
                    new Notice('Reconnecting...');
                }));
    }
}