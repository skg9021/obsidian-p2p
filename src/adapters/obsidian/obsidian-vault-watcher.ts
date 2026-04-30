import { App, TAbstractFile, TFile, TFolder } from 'obsidian';
import { IVaultWatcher, VaultEvent } from '../../core/interfaces';

/**
 * ObsidianVaultWatcher: IVaultWatcher implementation using Obsidian's workspace/vault events.
 * Implements echo suppression to prevent infinite sync loops.
 */
export class ObsidianVaultWatcher implements IVaultWatcher {
    private callback: ((event: VaultEvent) => void) | null = null;
    private ignoreSet: Set<string> = new Set();

    constructor(private app: App) {}

    public onEvent(cb: (event: VaultEvent) => void): void {
        this.callback = cb;
    }

    public ignoreNext(path: string): void {
        this.ignoreSet.add(path);
    }

    public start(): void {
        this.app.vault.on('create', this.handleCreate);
        this.app.vault.on('modify', this.handleModify);
        this.app.vault.on('delete', this.handleDelete);
        this.app.vault.on('rename', this.handleRename);
    }

    public stop(): void {
        this.app.vault.off('create', this.handleCreate);
        this.app.vault.off('modify', this.handleModify);
        this.app.vault.off('delete', this.handleDelete);
        this.app.vault.off('rename', this.handleRename);
    }

    public destroy(): void {
        this.stop();
        this.callback = null;
    }

    private handleCreate = (file: TAbstractFile) => {
        if (this.shouldIgnore(file.path)) return;
        this.callback?.({
            type: 'create',
            path: file.path,
            isFolder: file instanceof TFolder
        });
    };

    private handleModify = (file: TAbstractFile) => {
        if (this.shouldIgnore(file.path)) return;
        this.callback?.({
            type: 'modify',
            path: file.path,
            isFolder: file instanceof TFolder
        });
    };

    private handleDelete = (file: TAbstractFile) => {
        if (this.shouldIgnore(file.path)) return;
        this.callback?.({
            type: 'delete',
            path: file.path,
            isFolder: file instanceof TFolder
        });
    };

    private handleRename = (file: TAbstractFile, oldPath: string) => {
        // Renames are special: we might need to ignore the old path OR the new path
        if (this.shouldIgnore(file.path) || this.shouldIgnore(oldPath)) return;
        this.callback?.({
            type: 'rename',
            path: file.path,
            oldPath: oldPath,
            isFolder: file instanceof TFolder
        });
    };

    private shouldIgnore(path: string): boolean {
        if (this.ignoreSet.has(path)) {
            this.ignoreSet.delete(path);
            return true;
        }
        return false;
    }
}
