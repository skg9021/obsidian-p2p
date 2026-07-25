import { ItemView, WorkspaceLeaf, Notice, ViewStateResult } from 'obsidian';
import type P2PSyncPlugin from '../../main';
import DiffView from '../components/views/DiffView.svelte';

export const VIEW_TYPE_HISTORY_DIFF = 'p2p-history-diff-view';

export class HistoryDiffView extends ItemView {
    private component?: DiffView;
    private plugin: P2PSyncPlugin;
    private historicalContent: string = '';
    private currentContent: string = '';
    private fileName: string = '';
    private versionLabel: string = '';
    private nodeId: string = '';

    constructor(leaf: WorkspaceLeaf, plugin: P2PSyncPlugin) {
        super(leaf);
        this.plugin = plugin;
    }

    getViewType() {
        return VIEW_TYPE_HISTORY_DIFF;
    }

    getDisplayText() {
        return `Diff: ${this.fileName}`;
    }

    getIcon() {
        return 'history';
    }

    async onOpen() {
        this.render();
    }

    async onClose() {
        if (this.component) {
            this.component.$destroy();
        }
    }

    async setState(state: any, result: ViewStateResult): Promise<void> {
        this.historicalContent = state.historicalContent || '';
        this.currentContent = state.currentContent || '';
        this.fileName = state.fileName || 'Unknown File';
        this.nodeId = state.nodeId || '';
        this.versionLabel = state.versionLabel || 'a previous version';
        
        if (this.component) {
            this.component.$set({
                historicalContent: this.historicalContent,
                currentContent: this.currentContent,
                fileName: this.fileName,
                nodeId: this.nodeId
            });
        }
        
        if ((this.leaf as any).updateHeader) {
            (this.leaf as any).updateHeader();
        }
    }

    private render() {
        const container = this.containerEl.children[1];
        container.empty();
        
        this.component = new DiffView({
            target: container,
            props: {
                historicalContent: this.historicalContent,
                currentContent: this.currentContent,
                fileName: this.fileName,
                nodeId: this.nodeId,
                onRestore: async (content: string) => {
                    if (this.nodeId && this.plugin.loroService) {
                        try {
                            const message = `Restored to version from ${this.versionLabel}`;
                            await this.plugin.loroService.setText(this.nodeId, content, message);
                            new Notice(`Restored "${this.fileName}" successfully.`);
                            // Close the diff view automatically
                            this.leaf.detach();
                        } catch (e) {
                            console.error("Restore failed:", e);
                            new Notice(`Failed to restore "${this.fileName}": ${e.message}`);
                        }
                    }
                }
            }
        });
    }
}
