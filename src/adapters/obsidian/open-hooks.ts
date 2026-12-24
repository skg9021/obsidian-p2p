import { App, EventRef, Notice, TFile } from 'obsidian';
import type { SyncCore } from '../../core/sync-core';

export interface OpenHooksController {
  destroy(): void;
}

export interface OpenHooksOptions {
  onFetchStart?: (path: string) => void;
  onFetchEnd?: (path: string) => void;
}

/**
 * Binds `workspace.on('file-open')` to fetch placeholders and unfetched embedded
 * attachments, and binds `document.visibilitychange` to `core.onAppBackground()`
 * and `core.onAppForeground()`.
 */
export function attachOpenHooks(
  app: App,
  core: SyncCore,
  options: OpenHooksOptions = {},
): OpenHooksController {
  const fetchPath = async (path: string, noticeLabel?: string): Promise<void> => {
    let notice: Notice | null = null;
    options.onFetchStart?.(path);
    try {
      if (noticeLabel) {
        notice = new Notice(`Downloading ${noticeLabel}...`, 0);
      }
      await core.fetch(path);
    } finally {
      if (notice && typeof notice.hide === 'function') {
        notice.hide();
      }
      options.onFetchEnd?.(path);
    }
  };

  const handleFileOpen = async (file: TFile | null): Promise<void> => {
    if (!file) {
      return;
    }

    const view = core.getView();
    const entry = view.entries.get(file.path);
    if (entry && !entry.fetched) {
      await fetchPath(file.path, file.name || file.path);
    }

    const cache = app.metadataCache.getFileCache(file);
    const embeds = cache?.embeds ?? [];
    for (const embed of embeds) {
      const target = app.metadataCache.getFirstLinkpathDest(embed.link, file.path);
      if (!target) {
        continue;
      }
      const embedEntry = core.getView().entries.get(target.path);
      if (embedEntry && !embedEntry.fetched) {
        try {
          await fetchPath(target.path);
        } catch {
          // Continue fetching remaining embeds even if one fails.
        }
      }
    }
  };

  const fileOpenRef: EventRef = app.workspace.on('file-open', (file) => {
    void handleFileOpen(file).catch(() => undefined);
  });

  const handleVisibilityChange = (): void => {
    if (typeof document === 'undefined') {
      return;
    }
    if (document.visibilityState === 'hidden') {
      void core.onAppBackground();
    } else if (document.visibilityState === 'visible') {
      void core.onAppForeground();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  return {
    destroy(): void {
      app.workspace.offref(fileOpenRef);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    },
  };
}
