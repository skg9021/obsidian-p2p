import { App, EventRef, MarkdownView, TAbstractFile, TFolder } from 'obsidian';
import type { DiskEvent } from '../../core/bridge/disk-bridge';
import type { EditorPort } from '../../core/ports';

const DEFAULT_DEBOUNCE_MS = 300;

/**
 * Watches Obsidian vault events, coalesces them into 300 ms debounced batches
 * for `DiskBridge.onDiskBatch`, and implements `EditorPort` (`ignoreNext` and
 * `isEditorOpen`).
 */
export class ObsidianVaultWatcher implements EditorPort {
  private readonly ignoreSet = new Set<string>();
  private readonly pendingEvents: DiskEvent[] = [];
  private readonly eventRefs: EventRef[] = [];
  private batchCallback: ((events: DiskEvent[]) => void | Promise<void>) | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly app: App,
    private readonly debounceMs: number = DEFAULT_DEBOUNCE_MS,
  ) {}

  onBatch(cb: (events: DiskEvent[]) => void | Promise<void>): void {
    this.batchCallback = cb;
  }

  ignoreNext(path: string): void {
    this.ignoreSet.add(path);
  }

  isEditorOpen(path: string): boolean {
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === path) {
        return true;
      }
    }
    return false;
  }

  start(): void {
    if (this.eventRefs.length > 0) {
      return;
    }
    this.eventRefs.push(
      this.app.vault.on('create', this.handleCreate),
      this.app.vault.on('modify', this.handleModify),
      this.app.vault.on('delete', this.handleDelete),
      this.app.vault.on('rename', this.handleRename),
    );
  }

  stop(): void {
    for (const ref of this.eventRefs) {
      this.app.vault.offref(ref);
    }
    this.eventRefs.length = 0;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingEvents.length = 0;
  }

  destroy(): void {
    this.stop();
    this.batchCallback = null;
    this.ignoreSet.clear();
  }

  private handleCreate = (file: TAbstractFile): void => {
    if (file instanceof TFolder || this.shouldIgnore(file.path)) {
      return;
    }
    this.enqueue({ type: 'create', path: file.path });
  };

  private handleModify = (file: TAbstractFile): void => {
    if (file instanceof TFolder || this.shouldIgnore(file.path)) {
      return;
    }
    this.enqueue({ type: 'modify', path: file.path });
  };

  private handleDelete = (file: TAbstractFile): void => {
    if (file instanceof TFolder || this.shouldIgnore(file.path)) {
      return;
    }
    this.enqueue({ type: 'delete', path: file.path });
  };

  private handleRename = (file: TAbstractFile, oldPath: string): void => {
    if (file instanceof TFolder) {
      return;
    }
    if (this.shouldIgnore(file.path) || this.shouldIgnore(oldPath)) {
      return;
    }
    this.enqueue({ type: 'rename', path: file.path, oldPath });
  };

  private shouldIgnore(path: string): boolean {
    if (this.ignoreSet.has(path)) {
      this.ignoreSet.delete(path);
      return true;
    }
    return false;
  }

  private enqueue(event: DiskEvent): void {
    this.pendingEvents.push(event);
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushNow();
    }, this.debounceMs);
  }

  private flushNow(): void {
    if (this.pendingEvents.length === 0) {
      return;
    }
    const batch = this.pendingEvents.splice(0, this.pendingEvents.length);
    if (this.batchCallback) {
      void this.batchCallback(batch);
    }
  }
}
