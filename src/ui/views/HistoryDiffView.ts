import type { OpId } from 'loro-crdt';
import { ItemView, Notice, ViewStateResult, WorkspaceLeaf } from 'obsidian';
import type P2PSyncPlugin from '../../main';
import DiffView from '../components/views/DiffView.svelte';

export const VIEW_TYPE_HISTORY_DIFF = 'p2p-history-diff-view';

interface HistoryDiffState {
  historicalContent?: string;
  currentContent?: string;
  fileName?: string;
  filePath?: string;
  docId?: string;
  frontiers?: OpId[];
  versionLabel?: string;
}

export class HistoryDiffView extends ItemView {
  private component?: DiffView;
  private historicalContent = '';
  private currentContent = '';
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
    this.historicalContent = typed.historicalContent ?? '';
    this.currentContent = typed.currentContent ?? '';
    this.fileName = typed.fileName ?? 'Unknown File';
    this.filePath = typed.filePath ?? '';
    this.docId = typed.docId ?? '';
    this.frontiers = Array.isArray(typed.frontiers) ? typed.frontiers : [];
    this.versionLabel = typed.versionLabel ?? 'a previous version';

    if (this.component) {
      this.component.$set({
        historicalContent: this.historicalContent,
        currentContent: this.currentContent,
        fileName: this.fileName,
        nodeId: this.docId,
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
        historicalContent: this.historicalContent,
        currentContent: this.currentContent,
        fileName: this.fileName,
        nodeId: this.docId,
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
