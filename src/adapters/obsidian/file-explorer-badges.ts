import type { App, EventRef } from 'obsidian';
import type { DownloadQueueState, SyncCore } from '../../core/sync-core';

export const PLACEHOLDER_CLASS = 'p2p-file-placeholder';
export const FETCHING_CLASS = 'p2p-file-fetching';
export const BADGE_CLASS = 'p2p-file-badge';
export const PLACEHOLDER_LABEL = 'Not downloaded yet';
export const FETCHING_LABEL = 'Downloading...';

const MUTATION_DEBOUNCE_MS = 50;

export interface FileExplorerBadgesController {
  markFetching(path: string): void;
  unmarkFetching(path: string): void;
  refresh(): void;
  destroy(): void;
}

interface QueueStateWithPaths extends DownloadQueueState {
  currentFile?: string | null;
  currentPath?: string | null;
  activePaths?: ReadonlyArray<string>;
}

interface WorkspaceWithContainer {
  containerEl?: ParentNode & Node;
  on?: App['workspace']['on'];
  offref?: App['workspace']['offref'];
  onLayoutReady?: App['workspace']['onLayoutReady'];
}

interface VaultWithEvents {
  on?: App['vault']['on'];
  offref?: App['vault']['offref'];
}

function normalizeVaultPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function extractQueueFetchingPaths(state: DownloadQueueState | null | undefined): Set<string> {
  const paths = new Set<string>();
  if (!state || !state.running) {
    return paths;
  }
  const extended = state as QueueStateWithPaths;
  if (typeof extended.currentFile === 'string') {
    const norm = normalizeVaultPath(extended.currentFile);
    if (norm.length > 0) {
      paths.add(norm);
    }
  }
  if (typeof extended.currentPath === 'string') {
    const norm = normalizeVaultPath(extended.currentPath);
    if (norm.length > 0) {
      paths.add(norm);
    }
  }
  if (Array.isArray(extended.activePaths)) {
    for (const p of extended.activePaths) {
      if (typeof p === 'string') {
        const norm = normalizeVaultPath(p);
        if (norm.length > 0) {
          paths.add(norm);
        }
      }
    }
  }
  return paths;
}

function isBadgeNode(node: Node): boolean {
  const el = node as Element;
  if (typeof el.classList?.contains === 'function' && el.classList.contains(BADGE_CLASS)) {
    return true;
  }
  return false;
}

function hasRelevantMutation(records: MutationRecord[]): boolean {
  for (const record of records) {
    if (record.type === 'attributes') {
      return true;
    }
    for (let i = 0; i < record.addedNodes.length; i += 1) {
      if (!isBadgeNode(record.addedNodes[i])) {
        return true;
      }
    }
    for (let i = 0; i < record.removedNodes.length; i += 1) {
      if (!isBadgeNode(record.removedNodes[i])) {
        return true;
      }
    }
  }
  return false;
}

function ensureBadge(titleEl: Element, label: string): void {
  let badge = titleEl.querySelector(`.${BADGE_CLASS}`);
  if (!badge) {
    const doc = titleEl.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    if (!doc) {
      return;
    }
    badge = doc.createElement('span');
    badge.classList.add(BADGE_CLASS);
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', label);
    badge.setAttribute('title', label);
    titleEl.appendChild(badge);
    return;
  }

  if (badge.getAttribute('role') !== 'img') {
    badge.setAttribute('role', 'img');
  }
  if (badge.getAttribute('aria-label') !== label) {
    badge.setAttribute('aria-label', label);
  }
  if (badge.getAttribute('title') !== label) {
    badge.setAttribute('title', label);
  }
}

function removeBadge(titleEl: Element): void {
  const badge = titleEl.querySelector(`.${BADGE_CLASS}`);
  if (badge) {
    badge.remove();
  }
}

/**
 * Decorates Obsidian File Explorer `.nav-file-title[data-path]` rows with
 * placeholder and actively-fetching badges driven by `SyncCore`.
 */
export function attachFileExplorerBadges(
  app: App,
  core: SyncCore,
): FileExplorerBadgesController {
  const workspace = app.workspace as unknown as WorkspaceWithContainer | undefined;
  const vault = app.vault as unknown as VaultWithEvents | undefined;

  const fetchingCounts = new Map<string, number>();
  let queueFetchingPaths = extractQueueFetchingPaths(core.queue$.get());
  let destroyed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let observer: MutationObserver | null = null;
  let observedTargets: Node[] = [];

  const getRoot = (): (ParentNode & Partial<Node>) | null => {
    if (workspace?.containerEl) {
      return workspace.containerEl;
    }
    if (typeof document !== 'undefined') {
      return document;
    }
    return null;
  };

  const refresh = (): void => {
    if (destroyed) {
      return;
    }
    const root = getRoot();
    if (!root || typeof root.querySelectorAll !== 'function') {
      return;
    }

    const entries = core.getView().entries;
    const nodes = root.querySelectorAll('.nav-file-title[data-path]');
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      const rawPath = el.getAttribute('data-path');
      const path = rawPath ? normalizeVaultPath(rawPath) : '';
      if (!path) {
        continue;
      }

      const isFetching = (fetchingCounts.get(path) ?? 0) > 0 || queueFetchingPaths.has(path);
      const entry = entries.get(path);
      const isPlaceholder = !isFetching && entry?.fetched === false;

      if (isFetching) {
        if (!el.classList.contains(FETCHING_CLASS)) {
          el.classList.add(FETCHING_CLASS);
        }
        if (el.classList.contains(PLACEHOLDER_CLASS)) {
          el.classList.remove(PLACEHOLDER_CLASS);
        }
        ensureBadge(el, FETCHING_LABEL);
      } else if (isPlaceholder) {
        if (!el.classList.contains(PLACEHOLDER_CLASS)) {
          el.classList.add(PLACEHOLDER_CLASS);
        }
        if (el.classList.contains(FETCHING_CLASS)) {
          el.classList.remove(FETCHING_CLASS);
        }
        ensureBadge(el, PLACEHOLDER_LABEL);
      } else {
        if (el.classList.contains(PLACEHOLDER_CLASS)) {
          el.classList.remove(PLACEHOLDER_CLASS);
        }
        if (el.classList.contains(FETCHING_CLASS)) {
          el.classList.remove(FETCHING_CLASS);
        }
        removeBadge(el);
      }
    }
  };

  const scheduleRefresh = (): void => {
    if (destroyed) {
      return;
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      refresh();
    }, MUTATION_DEBOUNCE_MS);
  };

  const attachObserver = (): void => {
    if (destroyed || typeof MutationObserver === 'undefined') {
      return;
    }
    const root = getRoot();
    if (!root) {
      return;
    }

    let targets: Node[] = [];
    if (typeof root.querySelectorAll === 'function') {
      const leaves = root.querySelectorAll('.workspace-leaf-content[data-type="file-explorer"]');
      if (leaves.length > 0) {
        targets = Array.from(leaves);
      } else {
        const navContainers = root.querySelectorAll('.nav-files-container');
        if (navContainers.length > 0) {
          targets = Array.from(navContainers);
        }
      }
    }
    if (targets.length === 0) {
      targets = [root as Node];
    }

    if (
      targets.length === observedTargets.length &&
      targets.every((t, idx) => t === observedTargets[idx])
    ) {
      return;
    }

    if (observer) {
      observer.disconnect();
    }
    observer = new MutationObserver((records) => {
      if (destroyed) {
        return;
      }
      if (hasRelevantMutation(records)) {
        scheduleRefresh();
      }
    });
    const observeOptions: MutationObserverInit = {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-path'],
    };
    for (const target of targets) {
      observer.observe(target, observeOptions);
    }
    observedTargets = targets;
  };

  const unsubRemote = core.remoteChanged$.subscribe(() => {
    refresh();
  });

  const unsubQueue = core.queue$.subscribe((state) => {
    queueFetchingPaths = extractQueueFetchingPaths(state);
    refresh();
  });

  let layoutChangeRef: EventRef | null = null;
  if (typeof workspace?.on === 'function') {
    layoutChangeRef = workspace.on('layout-change', () => {
      attachObserver();
      refresh();
    });
  }

  if (typeof workspace?.onLayoutReady === 'function') {
    workspace.onLayoutReady(() => {
      if (destroyed) {
        return;
      }
      attachObserver();
      refresh();
    });
  }

  let vaultModifyRef: EventRef | null = null;
  if (typeof vault?.on === 'function') {
    vaultModifyRef = vault.on('modify', () => {
      scheduleRefresh();
    });
  }

  attachObserver();
  refresh();

  return {
    markFetching(path: string): void {
      if (destroyed || !path) {
        return;
      }
      const normalized = normalizeVaultPath(path);
      if (!normalized) {
        return;
      }
      fetchingCounts.set(normalized, (fetchingCounts.get(normalized) ?? 0) + 1);
      refresh();
    },

    unmarkFetching(path: string): void {
      if (destroyed || !path) {
        return;
      }
      const normalized = normalizeVaultPath(path);
      if (!normalized) {
        return;
      }
      const current = fetchingCounts.get(normalized) ?? 0;
      if (current <= 1) {
        fetchingCounts.delete(normalized);
      } else {
        fetchingCounts.set(normalized, current - 1);
      }
      refresh();
    },

    refresh,

    destroy(): void {
      if (destroyed) {
        return;
      }
      destroyed = true;

      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }

      if (observer) {
        observer.disconnect();
        observer = null;
      }
      observedTargets = [];

      unsubRemote();
      unsubQueue();

      if (layoutChangeRef && typeof workspace?.offref === 'function') {
        workspace.offref(layoutChangeRef);
        layoutChangeRef = null;
      }

      if (vaultModifyRef && typeof vault?.offref === 'function') {
        vault.offref(vaultModifyRef);
        vaultModifyRef = null;
      }

      fetchingCounts.clear();
      queueFetchingPaths = new Set<string>();

      const root = getRoot();
      if (root && typeof root.querySelectorAll === 'function') {
        const nodes = root.querySelectorAll('.nav-file-title[data-path]');
        for (let i = 0; i < nodes.length; i += 1) {
          const el = nodes[i];
          el.classList.remove(PLACEHOLDER_CLASS);
          el.classList.remove(FETCHING_CLASS);
          removeBadge(el);
        }
      }
    },
  };
}
