import { App, Notice, Plugin, TAbstractFile, TFile, TFolder } from 'obsidian';
import type { SyncCore } from '../../core/sync-core';

export interface CommandDeps {
  app: App;
  plugin: Plugin;
  getCore: () => SyncCore | null;
  showRelinkCode: () => void;
  showJoinStatus: () => Promise<void> | void;
  invitePerson: () => void;
  recoverOwner: () => void;
  toggleSidebar: () => Promise<void> | void;
}

function collectPaths(target: TAbstractFile): string[] {
  if (target instanceof TFile) {
    return [target.path];
  }
  if (target instanceof TFolder) {
    const paths: string[] = [];
    const walk = (folder: TFolder): void => {
      for (const child of folder.children) {
        if (child instanceof TFile) {
          paths.push(child.path);
        } else if (child instanceof TFolder) {
          walk(child);
        }
      }
    };
    walk(target);
    return paths;
  }
  return [];
}

export async function exportDiagnosticsToVault(app: App, core: SyncCore): Promise<string> {
  const payload = await core.exportDiagnostics(true);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `p2p-diagnostics-${stamp}.json`;
  await app.vault.adapter.write(filename, payload);
  return filename;
}

/**
 * Registers R1 Obsidian commands and the file-menu "Free up space" action.
 */
export function registerCommands(deps: CommandDeps): void {
  const { app, plugin, getCore, showRelinkCode, showJoinStatus, invitePerson, recoverOwner, toggleSidebar } = deps;

  plugin.addCommand({
    id: 'p2p-toggle-sidebar',
    name: 'Toggle P2P Sync side panel',
    callback: () => {
      void toggleSidebar();
    },
  });

  const requireCore = (): SyncCore | null => {
    const core = getCore();
    if (!core) {
      new Notice('Sync is not configured yet. Configure bucket settings first.');
      return null;
    }
    return core;
  };

  plugin.addCommand({
    id: 'p2p-check-bucket',
    name: 'Check bucket',
    callback: async () => {
      const core = requireCore();
      if (!core) return;
      new Notice('Checking bucket...');
      const res = await core.checkBucket();
      const warningSuffix =
        res.warnings.length > 0 ? `\nWarnings:\n- ${res.warnings.join('\n- ')}` : '';
      const lifecycleText =
        res.metadata.hiddenVersionDays !== null
          ? `${res.metadata.lifecycle} (${res.metadata.hiddenVersionDays}d)`
          : res.metadata.lifecycle;
      const noticeTimeout = res.warnings.length > 0 ? 10000 : undefined;
      if (res.ok) {
        new Notice(
          `Bucket OK (vault.json: ${res.vaultJson}, versioning: ${res.metadata.versioning}, lifecycle: ${lifecycleText})${warningSuffix}`,
          noticeTimeout,
        );
      } else {
        new Notice(
          `Bucket check failed: ${res.errors.join('; ') || 'unknown error'}${warningSuffix}`,
          noticeTimeout,
        );
      }
    },
  });

  plugin.addCommand({
    id: 'p2p-export-diagnostics',
    name: 'Export diagnostics',
    callback: async () => {
      const core = requireCore();
      if (!core) return;
      try {
        const filename = await exportDiagnosticsToVault(app, core);
        new Notice(`Diagnostics exported to ${filename}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        new Notice(`Failed to export diagnostics: ${msg}`);
      }
    },
  });

  plugin.addCommand({
    id: 'p2p-sync-now',
    name: 'Sync now',
    callback: async () => {
      const core = requireCore();
      if (!core) return;
      try {
        await core.flushNow();
        await core.pollNow();
        new Notice('Sync complete.');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        new Notice(`Sync failed: ${msg}`);
      }
    },
  });

  plugin.addCommand({
    id: 'p2p-compact-now',
    name: 'Compact now',
    callback: async () => {
      const core = requireCore();
      if (!core) return;
      try {
        const res = await core.compactNow();
        if (res.compacted) {
          new Notice(`Compacted ${res.compactedDocIds.length} doc(s).`);
        } else {
          new Notice(`Compaction skipped: ${res.reason ?? 'unknown reason'}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        new Notice(`Compaction failed: ${msg}`);
      }
    },
  });

  plugin.addCommand({ id: 'p2p-show-relink-code', name: 'Show re-link code', callback: () => showRelinkCode() });
  plugin.addCommand({ id: 'p2p-show-join-status', name: 'Show join status', callback: () => { void showJoinStatus(); } });
  plugin.addCommand({ id: 'p2p-invite-person', name: 'Invite person', callback: () => invitePerson() });
  plugin.addCommand({ id: 'p2p-recover-owner', name: 'Recover owner access', callback: () => recoverOwner() });

  const runFreeUpSpace = async (paths: string[]): Promise<void> => {
    const core = requireCore();
    if (!core || paths.length === 0) return;
    const { freed, skipped } = await core.freeUpSpace(paths);
    if (skipped.length > 0) {
      new Notice(
        `Freed ${freed.length} file(s); skipped ${skipped.length} with pending uploads.`,
      );
    } else {
      new Notice(`Freed space for ${freed.length} file(s).`);
    }
  };

  plugin.addCommand({
    id: 'p2p-free-up-space',
    name: 'Free up space for current file/folder',
    callback: async () => {
      const active = app.workspace.getActiveFile();
      if (!active) {
        new Notice('No active file to free up space for.');
        return;
      }
      await runFreeUpSpace([active.path]);
    },
  });

  plugin.addCommand({
    id: 'p2p-fetch-current-file',
    name: 'Fetch current file',
    callback: async () => {
      const core = requireCore();
      if (!core) return;
      const active = app.workspace.getActiveFile();
      if (!active) {
        new Notice('No active file to fetch.');
        return;
      }
      await core.fetch(active.path);
    },
  });

  plugin.registerEvent(
    app.workspace.on('file-menu', (menu, file) => {
      menu.addItem((item) => {
        item
          .setTitle('Free up space')
          .setIcon('cloud-off')
          .onClick(() => {
            const paths = collectPaths(file);
            void runFreeUpSpace(paths);
          });
      });
    }),
  );
}
