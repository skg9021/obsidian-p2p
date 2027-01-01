import { Notice, Platform, Plugin, TFile } from 'obsidian';
import { registerCommands } from './adapters/obsidian/commands';
import { LocalSecureStore } from './adapters/obsidian/local-secure-store';
import { type BucketAddress, checkBucketWithConfig, type CreateVaultSetupInput, P2PBootstrapper, saveBucketCredentialForVault } from './bootstrapper';
import {
  type DevicePlatform,
  generateNatureDeviceName,
  isLegacyDefaultDeviceName,
} from './core/history/device-names';
import type { HistoryService } from './core/history/history.service';
import { type BucketCredential, loadBucketCredential } from './core/members/crypto';
import type { MemberRole } from './core/members/log';
import type { InviteQrPayload, RelinkQrPayload, SubmitJoinRequestResult } from './core/members/service';
import type { BucketCheckResult, SyncCore } from './core/sync-core';
import { P2PSettingTab } from './settings';
import { DEFAULT_SETTINGS, type P2PSettings } from './settings-types';
import { ScanLinkQrModal, ShowRelinkQrModal } from './ui/link-modals';
import { updateLoroState } from './ui/loroStore';
import { InvitePersonModal, JoinWaitingModal, type RecoverOwnerInput, RecoverOwnerModal } from './ui/members/modals';
import { HistoryDiffView, VIEW_TYPE_HISTORY_DIFF } from './ui/views/HistoryDiffView';
import { P2PSidebarView, VIEW_TYPE_P2P_SIDEBAR } from './ui/views/SidebarView';
import { logger, updateLoggerSettings } from './utils/logger';

export default class P2PSyncPlugin extends Plugin {
  settings: P2PSettings = { ...DEFAULT_SETTINGS };
  private bootstrapper: P2PBootstrapper | null = null;

  getSyncCore(): SyncCore | null {
    return this.bootstrapper?.getSyncCore() ?? null;
  }

  getHistoryService(): HistoryService | null {
    return this.bootstrapper?.getHistoryService() ?? null;
  }

  async onload(): Promise<void> {
    logger.info(`[Main] Loading P2P Sync Plugin v${this.manifest.version}`);
    await this.loadSettings();

    this.registerView(VIEW_TYPE_P2P_SIDEBAR, (leaf) => new P2PSidebarView(leaf, this));
    this.registerView(VIEW_TYPE_HISTORY_DIFF, (leaf) => new HistoryDiffView(leaf, this));

    this.addRibbonIcon('refresh-cw', 'Open P2P Sync', () => {
      void this.activateSidebar('sync');
    });

    this.addSettingTab(new P2PSettingTab(this.app, this));

    registerCommands({
      app: this.app,
      plugin: this,
      getCore: () => this.getSyncCore(),
      showRelinkCode: () => this.openRelinkQrModal(),
      showJoinStatus: () => this.openJoinStatusModal(),
      invitePerson: () => this.openInvitePersonModal(),
      recoverOwner: () => this.openRecoverOwnerModal(),
      toggleSidebar: () => this.toggleSidebar(),
    });

    this.registerEvent(
      this.app.workspace.on('file-open', (file) => {
        void this.refreshHistory(file);
      }),
    );

    this.bootstrapper = new P2PBootstrapper(this.app, this, {
      onOpenSyncTab: () => {
        void this.activateSidebar('sync');
      },
      onRefreshHistory: () => {
        void this.refreshHistory();
      },
    });

    this.app.workspace.onLayoutReady(() => {
      void this.reinitializeSync();
    });
  }

  onunload(): void {
    logger.info('[Main] Unloading P2P Sync Plugin');
    if (this.bootstrapper) {
      const b = this.bootstrapper;
      this.bootstrapper = null;
      void b.destroy();
    }
  }

  getDevicePlatform(): DevicePlatform {
    return Platform.isMobile ? 'mobile' : 'desktop';
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<P2PSettings> | null;
    const merged: P2PSettings & { s3AccessKeyId?: unknown; s3SecretAccessKey?: unknown } = {
      ...DEFAULT_SETTINGS,
      ...(loaded ?? {}),
      settingsVersion: 1,
    };
    delete merged.s3AccessKeyId;
    delete merged.s3SecretAccessKey;
    this.settings = merged;
    if (isLegacyDefaultDeviceName(this.settings.deviceName)) {
      this.settings.deviceName = generateNatureDeviceName(this.getDevicePlatform());
      await this.saveData(this.settings);
    }
    updateLoggerSettings(this.settings);
  }

  getBucketCredential(): BucketCredential | null {
    const vaultId = this.settings.vaultId.trim();
    return vaultId ? loadBucketCredential(new LocalSecureStore(this.app, vaultId)) : null;
  }

  checkBucketWithConfig(address: BucketAddress, credential: BucketCredential): Promise<BucketCheckResult> {
    return this.bootstrapper
      ? this.bootstrapper.checkBucketWithConfig(address, credential, this.settings.vaultId)
      : checkBucketWithConfig(address, credential, this.settings.vaultId);
  }

  async saveBucketCredentialsAndReconnect(credential: BucketCredential): Promise<void> {
    saveBucketCredentialForVault(this.app, this.settings.vaultId, credential);
    await this.reinitializeSync();
  }

  private requireBootstrapper(): P2PBootstrapper {
    if (!this.bootstrapper) throw new Error('Sync engine is not initialized.');
    return this.bootstrapper;
  }

  createVaultWithSetup(input: CreateVaultSetupInput): Promise<{ vaultId: string; genesisHash: string }> {
    return this.requireBootstrapper().createVaultWithSetup(this.settings, () => this.saveSettings(), input);
  }

  joinWithInviteQr(qrPayload: string | InviteQrPayload, deviceName?: string): Promise<SubmitJoinRequestResult> {
    return this.requireBootstrapper().joinWithInviteQr(this.settings, () => this.saveSettings(), qrPayload, deviceName ?? this.settings.deviceName);
  }

  applyRelinkQr(qrPayload: string | RelinkQrPayload): Promise<void> {
    return this.requireBootstrapper().applyRelinkQr(this.settings, () => this.saveSettings(), qrPayload, () => this.reinitializeSync());
  }

  recoverOwnerWithSetup(input: RecoverOwnerInput): Promise<void> {
    return this.requireBootstrapper().recoverOwnerWithSetup(this.settings, () => this.saveSettings(), input, this.settings.deviceName);
  }

  async cancelPendingJoin(): Promise<void> {
    const core = this.getSyncCore();
    if (core) await core.members.cancelPendingJoin();
    this.settings.vaultId = '';
    await this.saveSettings();
    await this.reinitializeSync();
  }

  private showJoinWaitingModal(fingerprint: string, expiresAt: number, onDone?: () => void): void {
    new JoinWaitingModal(this.app, {
      fingerprint, expiresAt,
      onCancel: async () => { await this.cancelPendingJoin(); new Notice('Pending join cancelled.'); onDone?.(); },
    }).open();
  }

  openRelinkQrModal(): void {
    const core = this.getSyncCore();
    if (!core) { new Notice('Sync is not configured yet.'); return; }
    new ShowRelinkQrModal(this.app, () => core.members.relinkCode()).open();
  }

  openScanLinkQrModal(onDone?: () => void): void {
    new ScanLinkQrModal(this.app, {
      onInvite: async (_payload, raw) => {
        const res = await this.joinWithInviteQr(raw, this.settings.deviceName);
        this.showJoinWaitingModal(res.fingerprint, res.expiresAt, onDone);
        onDone?.();
      },
      onRelink: async (_payload, raw) => {
        await this.applyRelinkQr(raw);
        new Notice('Re-link applied. Reconnecting...');
        onDone?.();
      },
    }).open();
  }

  async openJoinStatusModal(onDone?: () => void): Promise<void> {
    const pending = await this.getSyncCore()?.members.pendingJoinStatus();
    if (!pending) { new Notice('No pending join request.'); return; }
    this.showJoinWaitingModal(pending.fingerprint, pending.expiresAt, onDone);
  }

  openInvitePersonModal(opts?: { personId?: string; initialDisplayName?: string; initialRole?: MemberRole }): void {
    const core = this.getSyncCore(), state = core?.members.state();
    if (!core || !state) { new Notice('Sync is not ready yet. Connect to a vault first.'); return; }
    if (!state.owners.has(core.deviceId)) { new Notice('Only a vault owner can invite people or add devices.'); return; }
    new InvitePersonModal(this.app, { ...opts, onCreateInvite: (o) => core.members.createInvite(o) }).open();
  }

  openRecoverOwnerModal(onDone?: () => void): void {
    const hasVault = this.settings.vaultId.trim().length > 0;
    new RecoverOwnerModal(this.app, {
      ...(hasVault ? { initial: { s3Endpoint: this.settings.s3Endpoint, s3Region: this.settings.s3Region, s3BucketName: this.settings.s3BucketName, vaultId: this.settings.vaultId } } : {}),
      onRecover: async (input) => { await this.recoverOwnerWithSetup(input); new Notice('Owner access recovered. Syncing vault...'); onDone?.(); },
    }).open();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    updateLoggerSettings(this.settings);
  }

  async syncDeviceName(): Promise<void> {
    const platform = this.getDevicePlatform();
    const trimmed = this.settings.deviceName.trim();
    if (trimmed.length === 0) {
      this.settings.deviceName = generateNatureDeviceName(platform);
      await this.saveSettings();
    }
    const core = this.getSyncCore();
    if (core) {
      core.setDeviceProfile(this.settings.deviceName, platform);
      await this.refreshHistory();
    }
  }

  async reinitializeSync(): Promise<void> {
    if (!this.bootstrapper) {
      return;
    }
    try {
      await this.bootstrapper.start(this.settings);
    } catch (err) {
      logger.error('[Main] Failed to start sync engine', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async toggleSidebar(): Promise<void> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_P2P_SIDEBAR);
    if (existing.length > 0) {
      workspace.detachLeavesOfType(VIEW_TYPE_P2P_SIDEBAR);
      return;
    }
    await this.activateSidebar('sync');
  }

  async activateSidebar(tab: 'sync' | 'history' = 'sync'): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_P2P_SIDEBAR)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (!rightLeaf) {
        return;
      }
      leaf = rightLeaf;
      await leaf.setViewState({ type: VIEW_TYPE_P2P_SIDEBAR, active: true });
    }
    workspace.revealLeaf(leaf);
    if (leaf.view instanceof P2PSidebarView) {
      leaf.view.setActiveTab(tab);
    }
    if (tab === 'history') {
      await this.refreshHistory();
    }
  }

  async refreshHistory(explicitFile?: TFile | null): Promise<void> {
    const core = this.getSyncCore();
    const historyService = this.getHistoryService();
    if (!core || !historyService) {
      return;
    }

    const file = explicitFile !== undefined ? explicitFile : this.app.workspace.getActiveFile();
    if (file && file.extension === 'md') {
      const entry = core.getView().entries.get(file.path);
      if (entry) {
        const sessions = await historyService.getCollatedNoteHistory(entry.docId);
        updateLoroState({
          history: sessions,
          historyTitle: file.basename,
          currentPath: file.path,
          currentDocId: entry.docId,
          lastUpdate: Date.now(),
        });
        return;
      }
    }

    const vaultSessions = historyService.getCollatedHistory();
    updateLoroState({
      history: vaultSessions,
      historyTitle: 'Vault Activity',
      currentPath: null,
      currentDocId: null,
      lastUpdate: Date.now(),
    });
  }
}
