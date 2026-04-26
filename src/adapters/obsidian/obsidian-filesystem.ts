import { App, TFile, TFolder, TAbstractFile } from 'obsidian';
import { IFileSystem } from '../../core/interfaces';

/**
 * ObsidianFileSystem: IFileSystem implementation for the Obsidian desktop/mobile app.
 * Uses the Obsidian Vault API and ensures atomic writes via vault.process().
 */
export class ObsidianFileSystem implements IFileSystem {
    constructor(
        private app: App
    ) {}

    public async read(path: string): Promise<string> {
        const file = this.getFile(path);
        return this.app.vault.read(file);
    }

    public async readBinary(path: string): Promise<Uint8Array> {
        const file = this.getFile(path);
        const buffer = await this.app.vault.readBinary(file);
        return new Uint8Array(buffer);
    }

    public async write(path: string, content: string): Promise<void> {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
            // Safe, atomic write via process()
            await this.app.vault.process(file, () => content);
        } else {
            await this.app.vault.create(path, content);
        }
    }

    public async writeBinary(path: string, content: Uint8Array): Promise<void> {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
            await this.app.vault.modifyBinary(file, content.buffer as ArrayBuffer);
        } else {
            await this.app.vault.createBinary(path, content.buffer as ArrayBuffer);
        }
    }

    public async delete(path: string): Promise<void> {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file) {
            // Dynamically detect Obsidian's trash setting (system vs local .trash)
            // Note: app.vault.config is an internal property, using cast to access
            const useSystemTrash = (this.app.vault as any).config?.trashOption === 'system';
            await this.app.vault.trash(file, useSystemTrash);
        }
    }

    public async rename(oldPath: string, newPath: string): Promise<void> {
        const file = this.app.vault.getAbstractFileByPath(oldPath);
        if (file) {
            await this.app.vault.rename(file, newPath);
        }
    }

    public async exists(path: string): Promise<boolean> {
        return !!this.app.vault.getAbstractFileByPath(path);
    }

    public async mkdir(path: string): Promise<void> {
        if (!(await this.exists(path))) {
            await this.app.vault.createFolder(path);
        }
    }

    public async listRecursive(path: string): Promise<{ path: string, isFolder: boolean, mtime: number, size: number }[]> {
        const folder = path === '' || path === '/' ? this.app.vault.getRoot() : this.getFileOrFolder(path);
        if (!(folder instanceof TFolder)) return [];

        const results: { path: string, isFolder: boolean, mtime: number, size: number }[] = [];
        
        const walk = (item: TFolder) => {
            for (const child of item.children) {
                if (child instanceof TFile) {
                    results.push({
                        path: child.path,
                        isFolder: false,
                        mtime: child.stat.mtime,
                        size: child.stat.size
                    });
                } else if (child instanceof TFolder) {
                    results.push({
                        path: child.path,
                        isFolder: true,
                        mtime: 0,
                        size: 0
                    });
                    walk(child);
                }
            }
        };

        walk(folder);
        return results;
    }

    public async stat(path: string): Promise<{ mtime: number, size: number } | undefined> {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
            return { mtime: file.stat.mtime, size: file.stat.size };
        }
        return undefined;
    }

    public async hash(path: string): Promise<string> {
        const data = await this.readBinary(path);
        const hashBuffer = await crypto.subtle.digest('SHA-256', data as any);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    }

    // --- Helpers ---

    private getFile(path: string): TFile {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) return file;
        throw new Error(`Path is not a file: ${path}`);
    }

    private getFileOrFolder(path: string): TAbstractFile {
        const item = this.app.vault.getAbstractFileByPath(path);
        if (item) return item;
        throw new Error(`Path not found: ${path}`);
    }
}
