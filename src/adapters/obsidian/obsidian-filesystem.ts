import { App, MarkdownView, TFile } from 'obsidian';
import type { DiskPort } from '../../core/ports';

const textDecoder = new TextDecoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

function parentFolderOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

/**
 * Obsidian `DiskPort` backed by `app.vault.adapter`, preserving `vault.process`
 * for open markdown files so active editor cursor/scroll state is not reset.
 */
export class ObsidianFileSystem implements DiskPort {
  constructor(private readonly app: App) {}

  async read(path: string): Promise<Uint8Array | null> {
    const exists = await this.app.vault.adapter.exists(path);
    if (!exists) {
      return null;
    }
    try {
      const buffer = await this.app.vault.adapter.readBinary(path);
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  async write(path: string, bytes: Uint8Array): Promise<void> {
    const parent = parentFolderOf(path);
    if (parent.length > 0) {
      await this.mkdir(parent);
    }

    if (path.endsWith('.md')) {
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing instanceof TFile && this.isMarkdownOpen(path)) {
        const text = textDecoder.decode(bytes);
        await this.app.vault.process(existing, () => text);
        return;
      }
    }

    await this.app.vault.adapter.writeBinary(path, toArrayBuffer(bytes));
  }

  async remove(path: string): Promise<void> {
    const exists = await this.app.vault.adapter.exists(path);
    if (!exists) {
      return;
    }
    await this.app.vault.adapter.remove(path);
  }

  async rename(from: string, to: string): Promise<void> {
    const parent = parentFolderOf(to);
    if (parent.length > 0) {
      await this.mkdir(parent);
    }
    const exists = await this.app.vault.adapter.exists(from);
    if (!exists) {
      return;
    }
    await this.app.vault.adapter.rename(from, to);
  }

  async mkdir(path: string): Promise<void> {
    if (!path || path === '/') {
      return;
    }
    const exists = await this.app.vault.adapter.exists(path);
    if (!exists) {
      await this.app.vault.adapter.mkdir(path);
    }
  }

  async stat(path: string): Promise<{ mtime: number; size: number } | null> {
    const info = await this.app.vault.adapter.stat(path);
    if (!info || info.type !== 'file') {
      return null;
    }
    return { mtime: info.mtime, size: info.size };
  }

  async list(): Promise<Array<{ path: string; mtime: number; size: number }>> {
    const results: Array<{ path: string; mtime: number; size: number }> = [];
    const queue: string[] = [''];

    while (queue.length > 0) {
      const dir = queue.shift() as string;
      let listed: { files: string[]; folders: string[] };
      try {
        listed = await this.app.vault.adapter.list(dir);
      } catch {
        continue;
      }

      for (const filePath of listed.files) {
        const info = await this.app.vault.adapter.stat(filePath);
        if (info && info.type === 'file') {
          results.push({ path: filePath, mtime: info.mtime, size: info.size });
        }
      }

      for (const folderPath of listed.folders) {
        if (
          folderPath === '.obsidian' ||
          folderPath.startsWith('.obsidian/') ||
          folderPath === '.git' ||
          folderPath.startsWith('.git/') ||
          folderPath === '.trash' ||
          folderPath.startsWith('.trash/')
        ) {
          continue;
        }
        queue.push(folderPath);
      }
    }

    return results;
  }

  private isMarkdownOpen(path: string): boolean {
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === path) {
        return true;
      }
    }
    return false;
  }
}
