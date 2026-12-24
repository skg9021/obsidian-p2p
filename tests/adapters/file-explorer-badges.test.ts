import type { App, TFile } from 'obsidian';
import {
  attachFileExplorerBadges,
  BADGE_CLASS,
  FETCHING_CLASS,
  FETCHING_LABEL,
  PLACEHOLDER_CLASS,
  PLACEHOLDER_LABEL,
} from '../../src/adapters/obsidian/file-explorer-badges';
import { attachOpenHooks } from '../../src/adapters/obsidian/open-hooks';
import type { ComputedView, ViewEntry } from '../../src/core/model/tree-view';
import type { DownloadQueueState, SyncCore } from '../../src/core/sync-core';

class MockClassList {
  private readonly set = new Set<string>();

  add(...tokens: string[]): void {
    for (const token of tokens) {
      this.set.add(token);
    }
  }

  remove(...tokens: string[]): void {
    for (const token of tokens) {
      this.set.delete(token);
    }
  }

  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class MockElement {
  readonly tagName: string;
  readonly classList = new MockClassList();
  readonly attributes = new Map<string, string>();
  readonly children: MockElement[] = [];
  parentNode: MockElement | null = null;
  ownerDocument: MockDocument;

  constructor(tagName: string, ownerDocument: MockDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(child: MockElement): MockElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (!this.parentNode) {
      return;
    }
    const idx = this.parentNode.children.indexOf(this);
    if (idx !== -1) {
      this.parentNode.children.splice(idx, 1);
    }
    this.parentNode = null;
  }

  private matchesSelector(selector: string): boolean {
    if (selector === '.nav-file-title[data-path]') {
      return this.classList.contains('nav-file-title') && this.attributes.has('data-path');
    }
    if (selector === `.${BADGE_CLASS}`) {
      return this.classList.contains(BADGE_CLASS);
    }
    if (selector.includes('data-type="file-explorer"') || selector.includes('.nav-files-container')) {
      return (
        (this.classList.contains('workspace-leaf-content') &&
          this.attributes.get('data-type') === 'file-explorer') ||
        this.classList.contains('nav-files-container')
      );
    }
    return false;
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const walk = (node: MockElement): void => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MockDocument {
  createElement(tagName: string): MockElement {
    return new MockElement(tagName, this);
  }
}

function createNavFileTitle(doc: MockDocument, path: string): MockElement {
  const el = doc.createElement('div');
  el.classList.add('nav-file-title');
  el.setAttribute('data-path', path);
  return el;
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = [];

  readonly callback: MutationCallback;
  target: Node | null = null;
  targets: Node[] = [];
  lastOptions: MutationObserverInit | null = null;
  disconnected = false;

  constructor(callback: MutationCallback) {
    this.callback = callback;
    FakeMutationObserver.instances.push(this);
  }

  observe(target: Node, options?: MutationObserverInit): void {
    this.target = target;
    this.targets.push(target);
    this.lastOptions = options ?? null;
    this.disconnected = false;
  }

  disconnect(): void {
    this.disconnected = true;
    this.targets = [];
  }

  takeRecords(): MutationRecord[] {
    return [];
  }

  trigger(
    addedNodes: unknown[] = [],
    removedNodes: unknown[] = [],
    type: MutationRecordType = 'childList',
  ): void {
    if (this.disconnected) {
      return;
    }
    const record = {
      type,
      addedNodes,
      removedNodes,
    } as unknown as MutationRecord;
    this.callback([record], this as unknown as MutationObserver);
  }
}

interface FakeCoreHarness {
  core: SyncCore;
  entries: Map<string, ViewEntry>;
  emitRemoteChanged: () => void;
  emitQueue: (state: DownloadQueueState & { currentFile?: string | null }) => void;
  getRemoteListenerCount: () => number;
  getQueueListenerCount: () => number;
  fetchMock: jest.Mock<Promise<void>, [string]>;
}

function createFakeCore(initialEntries: Array<{ path: string; fetched: boolean }>): FakeCoreHarness {
  const entries = new Map<string, ViewEntry>();
  for (const item of initialEntries) {
    entries.set(item.path, {
      diskPath: item.path,
      docId: `doc-${item.path}`,
      nodeId: '0@1' as ViewEntry['nodeId'],
      kind: item.path.endsWith('.md') ? 'md' : 'binary',
      fetched: item.fetched,
    });
  }

  const remoteListeners = new Set<(ev: unknown) => void>();
  const queueListeners = new Set<(state: DownloadQueueState) => void>();
  let queueState: DownloadQueueState = {
    active: 0,
    total: 0,
    completed: 0,
    running: false,
  };

  const fetchMock = jest.fn<Promise<void>, [string]>(async (path: string) => {
    const entry = entries.get(path);
    if (entry) {
      entry.fetched = true;
    }
  });

  const core = {
    getView: (): ComputedView => ({
      entries,
      folders: new Set<string>(),
      notices: [],
      docStates: new Map(),
    }),
    remoteChanged$: {
      subscribe: (listener: (ev: unknown) => void) => {
        remoteListeners.add(listener);
        return () => {
          remoteListeners.delete(listener);
        };
      },
    },
    queue$: {
      get: () => queueState,
      subscribe: (listener: (state: DownloadQueueState) => void) => {
        queueListeners.add(listener);
        return () => {
          queueListeners.delete(listener);
        };
      },
    },
    fetch: fetchMock,
  } as unknown as SyncCore;

  return {
    core,
    entries,
    emitRemoteChanged: () => {
      for (const listener of remoteListeners) {
        listener({ applied: 1 });
      }
    },
    emitQueue: (state) => {
      queueState = state;
      for (const listener of queueListeners) {
        listener(state);
      }
    },
    getRemoteListenerCount: () => remoteListeners.size,
    getQueueListenerCount: () => queueListeners.size,
    fetchMock,
  };
}

interface FakeAppHarness {
  app: App;
  doc: MockDocument;
  workspaceContainer: MockElement;
  explorerContainer: MockElement;
  triggerWorkspaceEvent: (name: string, ...args: unknown[]) => void;
  triggerVaultEvent: (name: string, ...args: unknown[]) => void;
  triggerLayoutReady: () => void;
  getWorkspaceListenerCount: (name: string) => number;
  getVaultListenerCount: (name: string) => number;
}

function createFakeApp(options: { mountExplorer?: boolean } = {}): FakeAppHarness {
  const doc = new MockDocument();
  const workspaceContainer = doc.createElement('div');
  const explorerContainer = doc.createElement('div');
  explorerContainer.classList.add('workspace-leaf-content');
  explorerContainer.setAttribute('data-type', 'file-explorer');
  if (options.mountExplorer !== false) {
    workspaceContainer.appendChild(explorerContainer);
  }

  const workspaceListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const vaultListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const layoutReadyCallbacks: Array<() => void> = [];

  const app = {
    workspace: {
      containerEl: workspaceContainer,
      on: (name: string, cb: (...args: unknown[]) => void) => {
        let set = workspaceListeners.get(name);
        if (!set) {
          set = new Set();
          workspaceListeners.set(name, set);
        }
        set.add(cb);
        return { name, cb };
      },
      offref: (ref: { name: string; cb: (...args: unknown[]) => void }) => {
        workspaceListeners.get(ref.name)?.delete(ref.cb);
      },
      onLayoutReady: (cb: () => void) => {
        layoutReadyCallbacks.push(cb);
      },
    },
    vault: {
      on: (name: string, cb: (...args: unknown[]) => void) => {
        let set = vaultListeners.get(name);
        if (!set) {
          set = new Set();
          vaultListeners.set(name, set);
        }
        set.add(cb);
        return { name, cb };
      },
      offref: (ref: { name: string; cb: (...args: unknown[]) => void }) => {
        vaultListeners.get(ref.name)?.delete(ref.cb);
      },
    },
    metadataCache: {
      getFileCache: jest.fn(() => null),
      getFirstLinkpathDest: jest.fn(() => null),
    },
  } as unknown as App;

  return {
    app,
    doc,
    workspaceContainer,
    explorerContainer,
    triggerWorkspaceEvent: (name, ...args) => {
      for (const cb of workspaceListeners.get(name) ?? []) {
        cb(...args);
      }
    },
    triggerVaultEvent: (name, ...args) => {
      for (const cb of vaultListeners.get(name) ?? []) {
        cb(...args);
      }
    },
    triggerLayoutReady: () => {
      for (const cb of layoutReadyCallbacks) {
        cb();
      }
    },
    getWorkspaceListenerCount: (name) => workspaceListeners.get(name)?.size ?? 0,
    getVaultListenerCount: (name) => vaultListeners.get(name)?.size ?? 0,
  };
}

describe('file-explorer-badges', () => {
  const originalMutationObserver = globalThis.MutationObserver;

  beforeEach(() => {
    FakeMutationObserver.instances = [];
    (globalThis as unknown as { MutationObserver: unknown }).MutationObserver = FakeMutationObserver;
  });

  afterEach(() => {
    jest.useRealTimers();
    (globalThis as unknown as { MutationObserver: unknown }).MutationObserver =
      originalMutationObserver;
  });

  test('applies placeholder class and badge only to unfetched files', () => {
    const { app, doc, explorerContainer } = createFakeApp();
    const fetchedEl = createNavFileTitle(doc, 'notes/local.md');
    const placeholderEl = createNavFileTitle(doc, 'notes/remote.md');
    const untrackedEl = createNavFileTitle(doc, 'notes/untracked.md');
    explorerContainer.appendChild(fetchedEl);
    explorerContainer.appendChild(placeholderEl);
    explorerContainer.appendChild(untrackedEl);

    const { core } = createFakeCore([
      { path: 'notes/local.md', fetched: true },
      { path: 'notes/remote.md', fetched: false },
    ]);

    const controller = attachFileExplorerBadges(app, core);

    expect(fetchedEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    expect(fetchedEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(fetchedEl.querySelector(`.${BADGE_CLASS}`)).toBeNull();

    expect(placeholderEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);
    expect(placeholderEl.classList.contains(FETCHING_CLASS)).toBe(false);
    const badge = placeholderEl.querySelector(`.${BADGE_CLASS}`);
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute('role')).toBe('img');
    expect(badge?.getAttribute('aria-label')).toBe(PLACEHOLDER_LABEL);
    expect(badge?.getAttribute('title')).toBe(PLACEHOLDER_LABEL);

    expect(untrackedEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    expect(untrackedEl.querySelector(`.${BADGE_CLASS}`)).toBeNull();

    controller.destroy();
  });

  test('transitions from placeholder to fetching and removes badge once fetched', () => {
    const { app, doc, explorerContainer } = createFakeApp();
    const noteEl = createNavFileTitle(doc, 'notes/remote.md');
    explorerContainer.appendChild(noteEl);

    const { core, entries } = createFakeCore([{ path: 'notes/remote.md', fetched: false }]);
    const controller = attachFileExplorerBadges(app, core);

    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);

    // Start fetching
    controller.markFetching('notes/remote.md');
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(true);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    const fetchingBadge = noteEl.querySelector(`.${BADGE_CLASS}`);
    expect(fetchingBadge?.getAttribute('aria-label')).toBe(FETCHING_LABEL);
    expect(fetchingBadge?.getAttribute('title')).toBe(FETCHING_LABEL);

    // Overlapping fetch stays fetching until all unmark
    controller.markFetching('notes/remote.md');
    controller.unmarkFetching('notes/remote.md');
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(true);

    // Complete fetch without fetched=true (e.g. offline failure) -> reverts to placeholder
    controller.unmarkFetching('notes/remote.md');
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);
    expect(noteEl.querySelector(`.${BADGE_CLASS}`)?.getAttribute('aria-label')).toBe(
      PLACEHOLDER_LABEL,
    );

    // Second fetch succeeds -> badge and classes removed
    controller.markFetching('notes/remote.md');
    entries.get('notes/remote.md')!.fetched = true;
    controller.unmarkFetching('notes/remote.md');
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    expect(noteEl.querySelector(`.${BADGE_CLASS}`)).toBeNull();

    controller.destroy();
  });

  test('updates badges on queue$ currentFile and remoteChanged$', () => {
    const { app, doc, explorerContainer } = createFakeApp();
    const noteEl = createNavFileTitle(doc, 'notes/queued.md');
    explorerContainer.appendChild(noteEl);

    const { core, entries, emitQueue, emitRemoteChanged } = createFakeCore([
      { path: 'notes/queued.md', fetched: false },
    ]);

    const controller = attachFileExplorerBadges(app, core);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);

    emitQueue({
      active: 1,
      total: 1,
      completed: 0,
      running: true,
      currentFile: 'notes/queued.md',
    });
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(true);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);

    entries.get('notes/queued.md')!.fetched = true;
    emitQueue({
      active: 0,
      total: 1,
      completed: 1,
      running: false,
      currentFile: null,
    });
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    expect(noteEl.querySelector(`.${BADGE_CLASS}`)).toBeNull();

    // Remote change marks file unfetched again (e.g. freed or new remote entry)
    entries.get('notes/queued.md')!.fetched = false;
    emitRemoteChanged();
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);
    expect(noteEl.querySelector(`.${BADGE_CLASS}`)).not.toBeNull();

    controller.destroy();
  });

  test('decorates newly expanded folder rows via debounced MutationObserver and ignores badge mutations', () => {
    jest.useFakeTimers();

    const { app, doc, explorerContainer } = createFakeApp();
    const { core } = createFakeCore([{ path: 'folder/child.md', fetched: false }]);

    const controller = attachFileExplorerBadges(app, core);
    expect(FakeMutationObserver.instances).toHaveLength(1);
    const observer = FakeMutationObserver.instances[0];
    expect(observer.target).toBe(explorerContainer);

    const childEl = createNavFileTitle(doc, 'folder/child.md');
    explorerContainer.appendChild(childEl);
    observer.trigger([childEl]);

    // Not yet decorated before debounce fires
    expect(childEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);

    jest.advanceTimersByTime(60);
    expect(childEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);
    const badge = childEl.querySelector(`.${BADGE_CLASS}`);
    expect(badge).not.toBeNull();

    // Badge-only mutation should not schedule a refresh
    const getViewSpy = jest.spyOn(core, 'getView');
    observer.trigger([badge]);
    jest.advanceTimersByTime(100);
    expect(getViewSpy).not.toHaveBeenCalled();

    controller.destroy();
  });

  test('destroy() disconnects observer, unsubscribes all listeners, and strips badges/classes', () => {
    const harness = createFakeApp();
    const noteEl = createNavFileTitle(harness.doc, 'notes/remote.md');
    harness.explorerContainer.appendChild(noteEl);

    const coreHarness = createFakeCore([{ path: 'notes/remote.md', fetched: false }]);
    const controller = attachFileExplorerBadges(harness.app, coreHarness.core);

    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);
    expect(noteEl.querySelector(`.${BADGE_CLASS}`)).not.toBeNull();
    expect(coreHarness.getRemoteListenerCount()).toBe(1);
    expect(coreHarness.getQueueListenerCount()).toBe(1);
    expect(harness.getWorkspaceListenerCount('layout-change')).toBe(1);
    expect(harness.getVaultListenerCount('modify')).toBe(1);

    controller.destroy();

    expect(FakeMutationObserver.instances[0].disconnected).toBe(true);
    expect(coreHarness.getRemoteListenerCount()).toBe(0);
    expect(coreHarness.getQueueListenerCount()).toBe(0);
    expect(harness.getWorkspaceListenerCount('layout-change')).toBe(0);
    expect(harness.getVaultListenerCount('modify')).toBe(0);

    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(noteEl.querySelector(`.${BADGE_CLASS}`)).toBeNull();

    // Calling controller methods after destroy is a safe no-op
    controller.markFetching('notes/remote.md');
    controller.refresh();
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(noteEl.querySelector(`.${BADGE_CLASS}`)).toBeNull();
  });

  test('open-hooks wires onFetchStart and onFetchEnd for opened placeholder and embedded attachments', async () => {
    const harness = createFakeApp();
    const noteEl = createNavFileTitle(harness.doc, 'notes/open.md');
    const embedEl = createNavFileTitle(harness.doc, 'assets/pic.png');
    harness.explorerContainer.appendChild(noteEl);
    harness.explorerContainer.appendChild(embedEl);

    const coreHarness = createFakeCore([
      { path: 'notes/open.md', fetched: false },
      { path: 'assets/pic.png', fetched: false },
    ]);

    const resolvers = new Map<string, () => void>();
    coreHarness.fetchMock.mockImplementation(
      (path: string) =>
        new Promise<void>((resolve) => {
          resolvers.set(path, () => {
            const entry = coreHarness.entries.get(path);
            if (entry) {
              entry.fetched = true;
            }
            resolve();
          });
        }),
    );

    const noteFile = { path: 'notes/open.md', name: 'open.md', extension: 'md' } as unknown as TFile;
    const embedFile = {
      path: 'assets/pic.png',
      name: 'pic.png',
      extension: 'png',
    } as unknown as TFile;
    (harness.app.metadataCache.getFileCache as jest.Mock).mockReturnValue({
      embeds: [{ link: 'assets/pic.png' }],
    });
    (harness.app.metadataCache.getFirstLinkpathDest as jest.Mock).mockReturnValue(embedFile);

    const badges = attachFileExplorerBadges(harness.app, coreHarness.core);
    const openHooks = attachOpenHooks(harness.app, coreHarness.core, {
      onFetchStart: (path) => badges.markFetching(path),
      onFetchEnd: (path) => badges.unmarkFetching(path),
    });

    harness.triggerWorkspaceEvent('file-open', noteFile);
    await Promise.resolve();

    // Note is actively fetching
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(true);
    expect(embedEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);

    // Finish note fetch -> starts embed fetch
    resolvers.get('notes/open.md')?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    expect(noteEl.querySelector(`.${BADGE_CLASS}`)).toBeNull();
    expect(embedEl.classList.contains(FETCHING_CLASS)).toBe(true);

    // Finish embed fetch -> embed badge cleared
    resolvers.get('assets/pic.png')?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(embedEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(embedEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    expect(embedEl.querySelector(`.${BADGE_CLASS}`)).toBeNull();

    openHooks.destroy();
    badges.destroy();
  });

  test('open-hooks calls onFetchEnd in finally when core.fetch rejects', async () => {
    const harness = createFakeApp();
    const noteEl = createNavFileTitle(harness.doc, 'notes/broken.md');
    harness.explorerContainer.appendChild(noteEl);

    const coreHarness = createFakeCore([{ path: 'notes/broken.md', fetched: false }]);
    coreHarness.fetchMock.mockRejectedValueOnce(new Error('network error'));

    const noteFile = {
      path: 'notes/broken.md',
      name: 'broken.md',
      extension: 'md',
    } as unknown as TFile;

    const badges = attachFileExplorerBadges(harness.app, coreHarness.core);
    const openHooks = attachOpenHooks(harness.app, coreHarness.core, {
      onFetchStart: (path) => badges.markFetching(path),
      onFetchEnd: (path) => badges.unmarkFetching(path),
    });

    harness.triggerWorkspaceEvent('file-open', noteFile);
    await new Promise((resolve) => setImmediate(resolve));

    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);
    expect(noteEl.querySelector(`.${BADGE_CLASS}`)?.getAttribute('aria-label')).toBe(
      PLACEHOLDER_LABEL,
    );

    openHooks.destroy();
    badges.destroy();
  });

  test('normalizes leading slashes and backslashes in markFetching/unmarkFetching and queue$', () => {
    const { app, doc, explorerContainer } = createFakeApp();
    const noteEl = createNavFileTitle(doc, 'notes/remote.md');
    explorerContainer.appendChild(noteEl);

    const { core, emitQueue } = createFakeCore([{ path: 'notes/remote.md', fetched: false }]);
    const controller = attachFileExplorerBadges(app, core);

    controller.markFetching('/notes/remote.md');
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(true);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);

    controller.unmarkFetching('notes\\remote.md');
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(noteEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);

    emitQueue({
      active: 1,
      total: 1,
      completed: 0,
      running: true,
      currentFile: '/notes/remote.md',
    });
    expect(noteEl.classList.contains(FETCHING_CLASS)).toBe(true);

    controller.destroy();
  });

  test('refreshes badge on in-place data-path attribute mutation (file rename)', () => {
    jest.useFakeTimers();

    const { app, doc, explorerContainer } = createFakeApp();
    const rowEl = createNavFileTitle(doc, 'notes/unfetched.md');
    explorerContainer.appendChild(rowEl);

    const { core } = createFakeCore([
      { path: 'notes/unfetched.md', fetched: false },
      { path: 'notes/local.md', fetched: true },
    ]);

    const controller = attachFileExplorerBadges(app, core);
    expect(rowEl.classList.contains(PLACEHOLDER_CLASS)).toBe(true);

    const observer = FakeMutationObserver.instances[0];
    expect(observer.lastOptions?.attributes).toBe(true);
    expect(observer.lastOptions?.attributeFilter).toEqual(['data-path']);

    // Simulate Obsidian renaming the row in-place by updating data-path
    rowEl.setAttribute('data-path', 'notes/local.md');
    observer.trigger([], [], 'attributes');

    jest.advanceTimersByTime(60);
    expect(rowEl.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    expect(rowEl.querySelector(`.${BADGE_CLASS}`)).toBeNull();

    controller.destroy();
  });

  test('observes multiple File Explorer containers and re-targets on onLayoutReady', () => {
    const harness = createFakeApp({ mountExplorer: false });
    const { core } = createFakeCore([{ path: 'notes/remote.md', fetched: false }]);

    const controller = attachFileExplorerBadges(harness.app, core);
    // Before explorer mounts, falls back to workspaceContainer
    expect(FakeMutationObserver.instances).toHaveLength(1);
    expect(FakeMutationObserver.instances[0].targets).toEqual([harness.workspaceContainer]);

    // Mount two File Explorer panes and fire onLayoutReady
    const secondExplorer = harness.doc.createElement('div');
    secondExplorer.classList.add('workspace-leaf-content');
    secondExplorer.setAttribute('data-type', 'file-explorer');
    const noteInSecond = createNavFileTitle(harness.doc, 'notes/remote.md');
    secondExplorer.appendChild(noteInSecond);

    harness.workspaceContainer.appendChild(harness.explorerContainer);
    harness.workspaceContainer.appendChild(secondExplorer);

    harness.triggerLayoutReady();

    expect(FakeMutationObserver.instances).toHaveLength(2);
    expect(FakeMutationObserver.instances[0].disconnected).toBe(true);
    expect(FakeMutationObserver.instances[1].targets).toEqual([
      harness.explorerContainer,
      secondExplorer,
    ]);
    expect(noteInSecond.classList.contains(PLACEHOLDER_CLASS)).toBe(true);

    controller.destroy();
  });

  test('open-hooks continues fetching remaining embeds when an earlier embed fails', async () => {
    const harness = createFakeApp();
    const embed1El = createNavFileTitle(harness.doc, 'assets/bad.png');
    const embed2El = createNavFileTitle(harness.doc, 'assets/good.png');
    harness.explorerContainer.appendChild(embed1El);
    harness.explorerContainer.appendChild(embed2El);

    const coreHarness = createFakeCore([
      { path: 'notes/open.md', fetched: true },
      { path: 'assets/bad.png', fetched: false },
      { path: 'assets/good.png', fetched: false },
    ]);

    coreHarness.fetchMock.mockImplementation(async (path: string) => {
      if (path === 'assets/bad.png') {
        throw new Error('corrupt blob');
      }
      const entry = coreHarness.entries.get(path);
      if (entry) {
        entry.fetched = true;
      }
    });

    const noteFile = { path: 'notes/open.md', name: 'open.md', extension: 'md' } as unknown as TFile;
    const embed1File = { path: 'assets/bad.png', name: 'bad.png', extension: 'png' } as unknown as TFile;
    const embed2File = { path: 'assets/good.png', name: 'good.png', extension: 'png' } as unknown as TFile;

    (harness.app.metadataCache.getFileCache as jest.Mock).mockReturnValue({
      embeds: [{ link: 'assets/bad.png' }, { link: 'assets/good.png' }],
    });
    (harness.app.metadataCache.getFirstLinkpathDest as jest.Mock).mockImplementation((link: string) =>
      link === 'assets/bad.png' ? embed1File : embed2File,
    );

    const badges = attachFileExplorerBadges(harness.app, coreHarness.core);
    const openHooks = attachOpenHooks(harness.app, coreHarness.core, {
      onFetchStart: (path) => badges.markFetching(path),
      onFetchEnd: (path) => badges.unmarkFetching(path),
    });

    harness.triggerWorkspaceEvent('file-open', noteFile);
    await new Promise((resolve) => setImmediate(resolve));

    expect(coreHarness.fetchMock).toHaveBeenCalledWith('assets/bad.png');
    expect(coreHarness.fetchMock).toHaveBeenCalledWith('assets/good.png');
    expect(embed1El.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(embed1El.classList.contains(PLACEHOLDER_CLASS)).toBe(true);
    expect(embed2El.classList.contains(FETCHING_CLASS)).toBe(false);
    expect(embed2El.classList.contains(PLACEHOLDER_CLASS)).toBe(false);
    expect(embed2El.querySelector(`.${BADGE_CLASS}`)).toBeNull();

    openHooks.destroy();
    badges.destroy();
  });
});
