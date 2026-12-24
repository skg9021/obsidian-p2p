import type { OpId } from 'loro-crdt';
import { ItemView, Notice, ViewStateResult, WorkspaceLeaf } from 'obsidian';
import type P2PSyncPlugin from '../../main';
import DiffView from '../components/views/DiffView.svelte';

export const VIEW_TYPE_HISTORY_DIFF = 'p2p-history-diff-view';

interface HistoryDiffState {
  previousContent?: string;
  selectedContent?: string;
  hasParent?: boolean;
  fileName?: string;
  filePath?: string;
  docId?: string;
  frontiers?: OpId[];
  versionLabel?: string;
}

export class HistoryDiffView extends ItemView {
  private component?: DiffView;
  private previousContent = '';
  private selectedContent = '';
  private hasParent = true;
  private fileName = '';
  private filePath = '';
  private docId = '';
  private frontiers: OpId[] = [];
  private versionLabel = '';

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: P2PSyncPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_HISTORY_DIFF;
  }

  getDisplayText(): string {
    return `Diff: ${this.fileName}`;
  }

  getIcon(): string {
    return 'history';
  }

  async onOpen(): Promise<void> {
    this.render();
  }

  async onClose(): Promise<void> {
    if (this.component) {
      this.component.$destroy();
      this.component = undefined;
    }
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const typed = (state ?? {}) as HistoryDiffState;
    this.previousContent = typed.previousContent ?? '';
    this.selectedContent = typed.selectedContent ?? '';
    this.hasParent = typed.hasParent ?? true;
    this.fileName = typed.fileName ?? 'Unknown File';
    this.filePath = typed.filePath ?? '';
    this.docId = typed.docId ?? '';
    this.frontiers = Array.isArray(typed.frontiers) ? typed.frontiers : [];
    this.versionLabel = typed.versionLabel ?? 'a previous version';

    if (this.component) {
      this.component.$set({
        previousContent: this.previousContent,
        selectedContent: this.selectedContent,
        hasParent: this.hasParent,
        fileName: this.fileName,
        versionLabel: this.versionLabel,
      });
    }

    await super.setState(state, result);
  }

  private render(): void {
    const container = this.contentEl;
    container.empty();

    this.component = new DiffView({
      target: container,
      props: {
        previousContent: this.previousContent,
        selectedContent: this.selectedContent,
        hasParent: this.hasParent,
        fileName: this.fileName,
        versionLabel: this.versionLabel,
        onRestore: async () => {
          const core = this.plugin.getSyncCore();
          if (!core || !this.filePath || this.frontiers.length === 0) {
            new Notice('Cannot restore: sync engine or version frontier unavailable.');
            return;
          }
          try {
            await core.revert(this.filePath, this.frontiers);
            new Notice(`Restored "${this.fileName}" to ${this.versionLabel}.`);
            this.leaf.detach();
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            new Notice(`Failed to restore "${this.fileName}": ${msg}`);
          }
        },
      },
    });
  }
}
