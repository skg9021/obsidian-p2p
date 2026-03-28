import { Plugin, App, TFile, Notice, TAbstractFile, Platform, debounce } from 'obsidian';
import { SecurityService } from './security';
import { P2PSettings, DEFAULT_SETTINGS, P2PSyncSettingTab } from './settings';
import { YjsService } from './services/yjs.service';
import { PeerInfo } from './services/p2p-types';
import { MqttStrategy } from './services/strategies/mqtt-strategy';
import { LocalStrategy } from './services/strategies/local-strategy';
import { LocalServerService } from './services/local-server.service';
import { LocalNetworkHostElectionService } from './services/local-network-host-election.service';
import { logger, updateLoggerSettings } from './services/logger.service';
import { FileTransferService } from './services/file-transfer.service';
import { MailboxBackend } from './services/backends/mailbox-backend.interface';
import { FirebaseSyncService } from './services/backends/firebase-sync.service';
import { RedisSyncService } from './services/backends/upstash-redis-sync.service';
import { UpstashRestTransport } from './services/backends/redis-transport';
import { MailboxSyncOrchestrator } from './services/backends/mailbox-sync-orchestrator';
import { S3SyncService } from './services/s3-sync.service';
import { ConfigSharingService } from './services/config-sharing.service';
import { buildCursorExtension } from './cursor-extension';
import { LeaderElectionService } from './services/leader-election.service';
import * as Y from 'yjs';

export default class P2PSyncPlugin extends Plugin {
    settings: P2PSettings;
    security: SecurityService;
    statusBarItem: HTMLElement;

    yjsService: YjsService;
    localServerService: LocalServerService;
    localNetworkHostElection: LocalNetworkHostElectionService;
    fileTransferService: FileTransferService;
    leaderElectionService: LeaderElectionService;
    mailboxBackend: MailboxBackend | null = null;
    mailboxOrchestrator: MailboxSyncOrchestrator | null = null;
    s3SyncService: S3SyncService;
    configSharingService: ConfigSharingService;

    connectedClients: PeerInfo[] = [];
    settingsTab: P2PSyncSettingTab;

    clientReconnectTimeout: any = null;
    clientReconnectAttempts: number = 0;
    maxReconnectDelay: number = 30000;

    saveSettingsDebounced = debounce(this.saveSettings.bind(this), 1000, true);

    async onload() {
        await this.loadSettings();

        // Initialize Logger
        updateLoggerSettings(this.settings);
        logger.info('Plugin loading...');

        // --- WEBRTC DEBUGGING (gated behind enableDebugLogs) ---
        if (this.settings.enableDebugLogs) {
            const wrapDataChannel = (dc: RTCDataChannel, pcId: string, label: string) => {
                logger.trace(`[WebRTC-${pcId}] DataChannel "${label}" created, readyState=${dc.readyState}`);
                dc.addEventListener('open', () => {
                    logger.trace(`[WebRTC-${pcId}] DataChannel "${label}" OPENED`);
                });
                dc.addEventListener('close', () => {
                    logger.trace(`[WebRTC-${pcId}] DataChannel "${label}" CLOSED`);
                });
                dc.addEventListener('error', (e: any) => {
                    logger.trace(`[WebRTC-${pcId}] DataChannel "${label}" ERROR:`, e.error?.message || e);
                });
                dc.addEventListener('message', (e: any) => {
                    const size = typeof e.data === 'string' ? e.data.length : e.data?.byteLength || 0;
                    logger.trace(`[WebRTC-${pcId}] DataChannel "${label}" RECV ${size} bytes`);
                });
                const origSend = dc.send.bind(dc);
                dc.send = (data: any) => {
                    const size = typeof data === 'string' ? data.length : data?.byteLength || 0;
                    logger.trace(`[WebRTC-${pcId}] DataChannel "${label}" SEND ${size} bytes`);
                    return origSend(data);
                };
            };

            const OrigPeerConnection = window.RTCPeerConnection;
            window.RTCPeerConnection = function (...args: any[]) {
                // @ts-ignore
                const pc = new OrigPeerConnection(...args);
                const id = Math.random().toString(36).substring(2, 6);

                logger.trace(`[WebRTC-${id}] Created PC with config:`, args[0]);

                // Intercept createDataChannel (initiator side)
                const origCreateDC = pc.createDataChannel.bind(pc);
                pc.createDataChannel = (label: string, ...dcArgs: any[]) => {
                    const dc = origCreateDC(label, ...dcArgs);
                    wrapDataChannel(dc, id, label);
                    return dc;
                };

                // Intercept ondatachannel (receiver side)
                pc.addEventListener('datachannel', (e: any) => {
                    logger.trace(`[WebRTC-${id}] Remote DataChannel received: "${e.channel.label}"`);
                    wrapDataChannel(e.channel, id, e.channel.label);
                });

                pc.addEventListener('icecandidate', (e: any) => {
                    if (e.candidate) {
                        logger.trace(`[WebRTC-${id}] Gathered LOCAL ICE Candidate:`, e.candidate.candidate);
                    } else {
                        logger.trace(`[WebRTC-${id}] Finished gathering ICE candidates.`);
                    }
                });

                pc.addEventListener('iceconnectionstatechange', () => {
                    logger.trace(`[WebRTC-${id}] ICE Connection State:`, pc.iceConnectionState);
                });

                pc.addEventListener('connectionstatechange', () => {
                    logger.trace(`[WebRTC-${id}] Connection State:`, pc.connectionState);
                });

                const origAddIceCandidate = pc.addIceCandidate.bind(pc);
                pc.addIceCandidate = async (candidate: any) => {
                    logger.trace(`[WebRTC-${id}] Adding REMOTE ICE Candidate:`, candidate?.candidate || candidate);
                    return origAddIceCandidate(candidate);
                };

                const origSetRemoteDescription = pc.setRemoteDescription.bind(pc);
                pc.setRemoteDescription = async (desc: any) => {
                    logger.trace(`[WebRTC-${id}] Set Remote Description (${desc?.type})`);
                    return origSetRemoteDescription(desc);
                };

                return pc;
            } as any;
        } // end debug logging gate
        // ----------------------------------

        // Initialize Security
        this.security = new SecurityService(this.settings.secretKey);
        await this.security.deriveKey(this.settings.secretKey);
        logger.info('Security service initialized');

        // Initialize Yjs Service (manages Y.Doc + both P2P providers + awareness)
        this.yjsService = new YjsService(this.app, this.settings);

        // Initialize Leader Election
        this.leaderElectionService = new LeaderElectionService(this.yjsService);
        logger.info('Leader Election service initialized');

        // Initialize Config Sharing Service
        this.configSharingService = new ConfigSharingService(
            this.yjsService,
            this.security,
            this.settings,
            async (newSettings) => {
                Object.assign(this.settings, newSettings);
                await this.saveSettings();
                new Notice('Settings updated from peer. Reloading...');
                this.unload();
                this.load(); // Re-initialize with new settings
                // Actually, reloading plugin is heavy. Better to reconfigure services.
            }
        );

        // Initialize Mailbox Backend (Firebase or Redis — mutually exclusive)
        if (this.settings.mailboxBackend === 'firebase') {
            if (!this.settings.firebaseProjectId || !this.settings.firebaseApiKey) {
                logger.warn('Firebase credentials not configured. Mailbox Backend disabled.');
            } else {
                const firebaseService = new FirebaseSyncService(
                    this.settings.firebaseProjectId,
                    this.settings.firebaseApiKey,
                    this.settings.firebaseAuthDomain,
                    this.settings.firebaseAppId,
                    this.settings.secretKey,
                    (input: string) => this.security.hashString(input)
                );
                await firebaseService.initialize();
                this.mailboxBackend = firebaseService;
                logger.info('Firebase Mailbox Backend initialized (REST API)');
            }
        } else if (this.settings.mailboxBackend === 'redis') {
            if (!this.settings.redisUrl || !this.settings.redisToken) {
                logger.warn('Redis credentials not configured. Mailbox Backend disabled.');
            } else {
                const transport = new UpstashRestTransport(this.settings.redisUrl, this.settings.redisToken);
                const redisService = new RedisSyncService(transport, this.settings.secretKey, this.security);
                await redisService.initialize();
                this.mailboxBackend = redisService;
                logger.info('Redis Mailbox Backend initialized (Upstash REST transport)');
            }
        }

        // ─── Boot Catch-up Sequence ──────────────────────────────
        // Order matters: 1) IndexedDB (automatic via y-indexeddb)
        //                2) S3 baseline snapshot
        //                3) Mailbox deltas (most recent)

        // Step 2: S3 Bootstrap (must complete before Mailbox pull)
        if (this.settings.enableS3Sync) {
            this.s3SyncService = new S3SyncService(this.settings, this.yjsService, this.security, this.leaderElectionService);
            await this.s3SyncService.initialize(); // awaits bootstrapFromS3() internally

            // Wire up Observer: S3 Snapshot -> Mailbox Purge (generic)
            this.s3SyncService.onSnapshotSuccess = async () => {
                if (this.mailboxBackend) {
                    await this.mailboxBackend.purge(null);
                }
            };

            logger.info('S3 Sync Service initialized (bootstrap complete)');
        }

        // Step 3: Mailbox Catch-up + Start Batched Push
        if (this.mailboxBackend) {
            this.mailboxOrchestrator = new MailboxSyncOrchestrator(
                this.mailboxBackend,
                this.yjsService.ydoc,
                this.settings.deviceName,
                {
                    cursorKey: `p2p-mailbox-cursor-${this.settings.secretKey}`,
                    s3Enabled: this.settings.enableS3Sync,
                    isLeader: () => this.leaderElectionService.getIsLeader(),
                }
            );
            await this.mailboxOrchestrator.catchup();
            this.mailboxOrchestrator.start();
            logger.info('Mailbox Orchestrator started (batched push + catch-up complete)');

            // Show warning for limited mode (Mailbox ON, S3 OFF)
            if (!this.settings.enableS3Sync) {
                new Notice('⚠️ Mailbox storage is limited without S3. Enable S3 for full durability.', 10000);
            }
        }

        this.yjsService.onPeersUpdated = (peers) => {
            // START TRACING
            const trace = new Error('Peer Update Tracer');
            logger.trace('[P2P Sync] onPeersUpdated stack:', trace.stack);
            // END TRACING
            logger.info(`Awareness peers: [${peers.map(p => `${p.name}(${p.source})`).join(', ')}]`);

            // Notify when new peers join
            const oldNames = new Set(this.connectedClients.map(p => p.name));
            for (const peer of peers) {
                if (!oldNames.has(peer.name)) {
                    new Notice(`🟢 ${peer.name} joined the room`);
                }
            }

            // Notify when peers leave
            const newNames = new Set(peers.map(p => p.name));
            for (const oldPeer of this.connectedClients) {
                if (!newNames.has(oldPeer.name)) {
                    new Notice(`🔴 ${oldPeer.name} left the room`);
                }
            }

            this.connectedClients = peers;
            if (this.configSharingService) {
                this.configSharingService.setupProviderActions();
            }
            if (this.settingsTab) this.settingsTab.updatePeerList();
        };

        // Register Strategies
        const mqttStrategy = new MqttStrategy();
        mqttStrategy.initialize(this.yjsService.ydoc, this.yjsService.awareness);
        this.yjsService.providerManager.registerStrategy(mqttStrategy);

        const localStrategy = new LocalStrategy();
        localStrategy.initialize(this.yjsService.ydoc, this.yjsService.awareness);
        this.yjsService.providerManager.registerStrategy(localStrategy);

        // Set our local IPs in awareness
        this.localServerService = new LocalServerService(this.settings);
        this.localServerService.getLocalIPs().then(ips => {
            const isHost = this.localNetworkHostElection?.isLocalHost || false;
            const port = isHost ? this.settings.localSyncPort : undefined;
            this.yjsService.setLocalNetworkMetadata(ips, isHost, port);
        });
        logger.info('Yjs service initialized');

        this.localServerService.setCallbacks(
            (clients) => {
                logger.info(`Signaling server connections: [${clients.join(', ')}]`);
            },
        );
        logger.info('Local signaling server service initialized');

        // Initialize Local Network Host Election Subsystem
        this.localNetworkHostElection = new LocalNetworkHostElectionService(this);

        // Initialize File Transfer Service
        this.fileTransferService = new FileTransferService(this.app, this.yjsService, this.settings, this.s3SyncService);
        logger.info('File Transfer service initialized');

        // UI & Commands
        this.settingsTab = new P2PSyncSettingTab(this.app, this);
        this.addSettingTab(this.settingsTab);

        this.registerEditorExtension(buildCursorExtension(this));

        this.statusBarItem = this.addStatusBarItem();
        this.statusBarItem.setText('🔴 P2P: Offline');

        // Bind ProviderManager's aggregated status to the UI
        this.yjsService.providerManager.onAggregatedStatusChanged = (status) => {
            let label = '🔴 P2P: Offline';
            if (status === 'connected') label = '🟢 P2P: Online';
            else if (status === 'connecting') label = '🟡 P2P: Connecting...';
            else if (status === 'error') label = '🔴 P2P: Error';

            this.statusBarItem.setText(label);
        };

        this.addCommand({ id: 'p2p-connect', name: 'Connect', callback: () => this.connect() });
        this.addCommand({ id: 'p2p-force-sync', name: 'Force Sync', callback: () => this.syncLocalToYjs() });
        this.addCommand({
            id: 'p2p-debug',
            name: 'Debug State',
            callback: () => {
                this.fileTransferService.debugState();
                logger.info('--- Yjs State ---');
                // @ts-ignore
                logger.info('Yjs ClientID:', this.yjsService.ydoc.clientID);
                // @ts-ignore
                logger.info('Provider Strategies:', this.yjsService.providerManager.strategies);
                logger.info('Aggregated Peers:', this.yjsService.providerManager.getPeers());
                logger.info('Connected Clients:', this.connectedClients);
            }
        });

        // File Watcher
        this.registerEvent(this.app.vault.on('modify', (file) => this.handleLocalModify(file)));
        this.registerEvent(this.app.vault.on('create', (file) => this.handleLocalModify(file)));
        this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.handleLocalRename(file, oldPath)));
        this.registerEvent(this.app.vault.on('delete', (file) => this.handleLocalDelete(file)));

        // Startup
        this.app.workspace.onLayoutReady(async () => {
            logger.info('Layout ready, starting sync and connection');

            const roomName = await this.getRoomName();
            await this.yjsService.initIndexedDB(roomName);

            this.fileTransferService.initialize();
            this.syncLocalToYjs();
            // this.connect();
        });

        logger.info('Plugin loaded successfully');
    }

    async onunload() {
        logger.info('Plugin unloading...');
        if (this.localNetworkHostElection) {
            this.localNetworkHostElection.stop();
        }
        this.disconnect();

        if (this.s3SyncService) {
            await this.s3SyncService.onAppClose();
            this.s3SyncService.destroy();
        }

        if (this.leaderElectionService) this.leaderElectionService.destroy();
        if (this.mailboxOrchestrator) await this.mailboxOrchestrator.destroy();
        if (this.mailboxBackend) this.mailboxBackend.destroy();
        this.yjsService.destroy();
        logger.info('Plugin unloaded');
    }

    async handleLocalModify(file: TAbstractFile) {
        if (!(file instanceof TFile)) return;
        logger.info(`Local file modified: ${file.path}`);

        if (file.extension === 'md') {
            this.yjsService.handleLocalModify(file);
        } else {
            // It's a binary file (image, pdf, etc.)
            this.fileTransferService.handleLocalFile(file);
        }
    }

    async syncLocalToYjs() {
        logger.info('Syncing local vault to Yjs');
        this.yjsService.syncLocalToYjs();
    }

    // --- Networking ---

    async connect() {
        logger.info('--- connect() called ---');
        this.disconnect();

        if (this.settings.enableMqttDiscovery) {
            const roomName = await this.getRoomName();
            await this.yjsService.providerManager.connectStrategy('mqtt', roomName, this.settings);
        }

        // ─── Local Network Sync ───
        if (this.settings.enableLocalSync) {
            await this.localNetworkHostElection.startElection();
        }

        this.fileTransferService.setupProviderActions();
        this.configSharingService.setupProviderActions(); // Setup config sharing actions
        this.yjsService.refreshPeerList();
        logger.info('--- connect() complete ---');
    }

    async requestConfigFromPeer(peerClientId: number) {
        if (this.configSharingService) {
            await this.configSharingService.requestConfig(peerClientId);
        }
    }

    async shareConfigWithPeer(peerClientId: number) {
        if (this.configSharingService) {
            await this.configSharingService.shareConfig(peerClientId);
        }
    }

    scheduleReconnect(roomName: string) {
        if (this.clientReconnectTimeout) clearTimeout(this.clientReconnectTimeout);

        const delay = Math.min(1000 * Math.pow(2, this.clientReconnectAttempts), this.maxReconnectDelay);
        logger.info(`Attempting reconnect in ${delay}ms (Attempt ${this.clientReconnectAttempts + 1})`);

        // Let ProviderManager handle the "Disconnected" UI state while we wait, 
        // or we could show a distinct UI for retrying. For now, just logging is fine.

        this.clientReconnectTimeout = setTimeout(() => {
            this.clientReconnectAttempts++;
            this.connect(); // Re-trigger connect which checks connection again
        }, delay);
    }

    disconnect() {
        if (this.clientReconnectTimeout) {
            clearTimeout(this.clientReconnectTimeout);
            this.clientReconnectTimeout = null;
        }
        logger.info('--- disconnect() called ---');
        this.yjsService.providerManager.disconnectAll();
        this.localServerService.stopServer();
        logger.info('All services disconnected');
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
        if (this.security) {
            await this.security.deriveKey(this.settings.secretKey);
        }
    }

    async handleLocalRename(file: TAbstractFile, oldPath: string) {
        if (!(file instanceof TFile)) return;
        // logger.info(`Local file renamed: ${oldPath} -> ${file.path}`);
        if (file.extension !== 'md') {
            this.fileTransferService.handleLocalRename(file, oldPath);
        }
    }

    async handleLocalDelete(file: TAbstractFile) {
        if (!(file instanceof TFile)) return;
        // Always set tombstone for all file types (propagates deletion to peers)
        this.yjsService.handleLocalDelete(file);
        // Additionally handle binary file cleanup
        if (file.extension !== 'md') {
            this.fileTransferService.handleLocalDelete(file);
        }
    }

    async getRoomName(): Promise<string> {
        const roomHash = await this.security.hashString(this.settings.secretKey);
        return `obsidian-p2p-${roomHash.substring(0, 16)}`;
    }

    async reloadMqttStrategy() {
        logger.info('--- reloadMqttStrategy() called ---');
        const roomName = await this.getRoomName();
        await this.yjsService.providerManager.connectStrategy('mqtt', roomName, this.settings);
        this.fileTransferService.setupProviderActions();
        this.yjsService.refreshPeerList();
    }

    async reloadLocalStrategy() {
        logger.info('--- reloadLocalStrategy() called ---');

        // Stop server if it's running
        this.localServerService.stopServer();
        this.yjsService.providerManager.disconnectStrategy('local');

        if (this.settings.enableLocalSync) {
            await this.localNetworkHostElection.startElection();
        }

        this.fileTransferService.setupProviderActions();
        this.yjsService.refreshPeerList();
    }

    async getLocalIPs() {
        return this.localServerService.getLocalIPs();
    }
}