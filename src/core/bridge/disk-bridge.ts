import { LoroDoc, OpId, TreeID } from 'loro-crdt';
import { MAX_BRIDGE_K, MIN_BRIDGE_K, bridgePeer } from '../members/crypto';
import { docIdFor } from '../model/doc-id';
import { genesisUpdate } from '../model/genesis';
import { NoteStore } from '../model/note-store';
import { ComputedView } from '../model/tree-view';
import { DocKind, VaultModel } from '../model/vault-model';
import { DiskPort, EditorPort, LocalStore, Random } from '../ports';
import { sha256Hex } from '../sync/store-utils';
import { VaultFilter } from './vault-filter';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface BaseRecord {
  path: string;
  docId: string;
  kind: DocKind;
  hash: string;
  frontier?: OpId[];
  placeholder: boolean;
}

export interface AppearedFile {
  path: string;
  hash: string;
}

export interface DetectedRename {
  base: BaseRecord;
  newPath: string;
  hash: string;
}

export interface RenameDetectionResult {
  renames: DetectedRename[];
  deletes: BaseRecord[];
  creates: AppearedFile[];
}

export interface DiskEvent {
  type: 'create' | 'modify' | 'delete' | 'rename';
  path: string;
  oldPath?: string;
}

export interface StagedBlob {
  docId: string;
  blobHash: string;
  blobBytes: Uint8Array;
}

export interface DiskBridgeNotice {
  kind: 'placeholder-edit';
  path: string;
  message: string;
}

export interface DiskBridgeOptions {
  vaultId: string;
  deviceId: string;
  publicKey: Uint8Array;
  vault: VaultModel;
  noteStore: NoteStore;
  disk: DiskPort;
  localStore: LocalStore;
  editor: EditorPort;
  random?: Random;
  filter?: VaultFilter;
  blobReader?: (blobHash: string) => Promise<Uint8Array | null>;
  onStageBlob?: (staged: StagedBlob) => Promise<void> | void;
  onNotice?: (notice: DiskBridgeNotice) => void;
  onFetched?: (docId: string) => void;
  onSoftDelete?: (docId: string) => void;
}

/**
 * Deterministic placeholder markdown content for an unfetched note (D4).
 */
export function notePlaceholder(docId: string): Uint8Array {
  const content = [
    '---',
    'p2p-sync: placeholder',
    `p2p-doc: ${docId}`,
    '---',
    'Not downloaded yet. Open this note while online to fetch it.',
  ].join('\n');
  return encoder.encode(content);
}

/**
 * Deterministic zero-byte placeholder for an unfetched attachment (D4).
 */
export function attachmentPlaceholder(): Uint8Array {
  return new Uint8Array(0);
}

export function placeholderHash(docId: string, kind: DocKind): string {
  return sha256Hex(kind === 'md' ? notePlaceholder(docId) : attachmentPlaceholder());
}

/**
 * Checks whether markdown bytes contain `p2p-sync: placeholder` YAML
 * frontmatter, protecting against copied placeholders or cleared IndexedDB.
 */
export function isPlaceholderFrontmatter(bytes: Uint8Array): boolean {
  const text = decoder.decode(bytes);
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return false;
  }
  return /^\s*p2p-sync\s*:\s*placeholder\s*$/m.test(match[1]);
}

/**
 * Exact-hash external rename detector (A5).
 *
 * A disappeared base and an appeared file are paired as a rename **only** when
 * their exact sha256 hash matches uniquely (1 disappeared : 1 appeared).
 * Ambiguous or unmatched entries become soft deletes and creates.
 */
export function detectRenames(
  disappeared: BaseRecord[],
  appeared: AppearedFile[],
): RenameDetectionResult {
  const disByHash = new Map<string, BaseRecord[]>();
  for (const base of disappeared) {
    const list = disByHash.get(base.hash);
    if (list) {
      list.push(base);
    } else {
      disByHash.set(base.hash, [base]);
    }
  }

  const appByHash = new Map<string, AppearedFile[]>();
  for (const file of appeared) {
    const list = appByHash.get(file.hash);
    if (list) {
      list.push(file);
    } else {
      appByHash.set(file.hash, [file]);
    }
  }

  const renames: DetectedRename[] = [];
  const deletes: BaseRecord[] = [];
  const creates: AppearedFile[] = [];
  const matchedHashes = new Set<string>();

  for (const [hash, disList] of disByHash.entries()) {
    const appList = appByHash.get(hash);
    if (disList.length === 1 && appList && appList.length === 1) {
      renames.push({ base: disList[0], newPath: appList[0].path, hash });
      matchedHashes.add(hash);
    } else {
      deletes.push(...disList);
    }
  }

  for (const [hash, appList] of appByHash.entries()) {
    if (!matchedHashes.has(hash)) {
      creates.push(...appList);
    }
  }

  return { renames, deletes, creates };
}

function isMarkdownPath(path: string): boolean {
  return path.toLowerCase().endsWith('.md');
}

function basename(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}

function splitParentAndName(path: string): { parent: string; name: string } {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const idx = normalized.lastIndexOf('/');
  if (idx === -1) {
    return { parent: '', name: normalized };
  }
  return { parent: normalized.slice(0, idx), name: normalized.slice(idx + 1) };
}

function frontiersEqual(a: OpId[], b: OpId[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const sortFn = (x: OpId, y: OpId): number => {
    if (x.peer !== y.peer) {
      return x.peer < y.peer ? -1 : 1;
    }
    return x.counter - y.counter;
  };
  const sa = [...a].sort(sortFn);
  const sb = [...b].sort(sortFn);
  for (let i = 0; i < sa.length; i++) {
    if (sa[i].peer !== sb[i].peer || sa[i].counter !== sb[i].counter) {
      return false;
    }
  }
  return true;
}

/**
 * Mediates all reads and writes between the CRDT view and `DiskPort`.
 *
 * Enforces:
 * - G4: 3-way merge against `base.frontier` via `forkAt`, never reverting
 *   concurrent remote edits.
 * - D4: Strict read-only placeholders that are never merged, uploaded, or
 *   clobbered if modified by the user.
 * - A5: Exact-hash external rename detection.
 */
export class DiskBridge {
  private readonly vaultId: string;
  private readonly deviceId: string;
  private readonly publicKey: Uint8Array;
  private readonly vault: VaultModel;
  private readonly noteStore: NoteStore;
  private readonly disk: DiskPort;
  private readonly localStore: LocalStore;
  private readonly editor: EditorPort;
  private readonly filter: VaultFilter;
  private readonly blobReader?: (blobHash: string) => Promise<Uint8Array | null>;
  private readonly onStageBlob?: (staged: StagedBlob) => Promise<void> | void;
  private readonly onNotice?: (notice: DiskBridgeNotice) => void;
  private readonly onFetched?: (docId: string) => void;
  private readonly onSoftDelete?: (docId: string) => void;

  constructor(opts: DiskBridgeOptions) {
    this.vaultId = opts.vaultId;
    this.deviceId = opts.deviceId;
    this.publicKey = new Uint8Array(opts.publicKey);
    this.vault = opts.vault;
    this.noteStore = opts.noteStore;
    this.disk = opts.disk;
    this.localStore = opts.localStore;
    this.editor = opts.editor;
    this.filter = opts.filter ?? new VaultFilter();
    this.blobReader = opts.blobReader;
    this.onStageBlob = opts.onStageBlob;
    this.onNotice = opts.onNotice;
    this.onFetched = opts.onFetched;
    this.onSoftDelete = opts.onSoftDelete;
  }

  private emitPlaceholderNotice(path: string): void {
    this.onNotice?.({
      kind: 'placeholder-edit',
      path,
      message: `${basename(path)} was not downloaded yet; edits to placeholders are not synced.`,
    });
  }

  pickBridgePeer(doc: LoroDoc): { peer: bigint; k: number } {
    const version = doc.version();
    const mainPeer = this.noteStore.peerId;
    for (let k = MIN_BRIDGE_K; k <= MAX_BRIDGE_K; k++) {
      const candidate = bridgePeer(this.publicKey, k);
      if (candidate === mainPeer) {
        continue;
      }
      if (version.get(candidate.toString() as `${number}`) === undefined) {
        return { peer: candidate, k };
      }
    }
    throw new RangeError(
      `All ${MAX_BRIDGE_K} bridge peers are already in use for this document`,
    );
  }

  private findCanonicalNodeId(docId: string): TreeID | undefined {
    const nodes = this.vault
      .getTreeNodes()
      .filter((n) => n.kind === 'file' && n.docId === docId);
    if (nodes.length === 0) {
      return undefined;
    }
    nodes.sort((a, b) => {
      if (a.createdLamport !== b.createdLamport) {
        return a.createdLamport - b.createdLamport;
      }
      if (a.createdPeer !== b.createdPeer) {
        const numA = /^\d+$/.test(a.createdPeer);
        const numB = /^\d+$/.test(b.createdPeer);
        if (numA && numB) {
          const ba = BigInt(a.createdPeer);
          const bb = BigInt(b.createdPeer);
          return ba < bb ? -1 : 1;
        }
        return a.createdPeer < b.createdPeer ? -1 : 1;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return nodes[0].id;
  }

  /**
   * CRDT → disk projection. Writes fetched notes/blobs and deterministic
   * placeholders for unfetched files, updating `LocalStore('bases')`.
   */
  async applyView(view: ComputedView): Promise<void> {
    for (const folder of view.folders) {
      await this.disk.mkdir(folder);
    }

    const baseEntries = await this.localStore.entries<BaseRecord>('bases');
    const basesByPath = new Map<string, BaseRecord>(baseEntries);
    const docIdsInView = new Set<string>();
    for (const entry of view.entries.values()) {
      docIdsInView.add(entry.docId);
    }

    // Remove files that are no longer in the view
    for (const [oldPath, base] of basesByPath.entries()) {
      if (view.entries.has(oldPath)) {
        continue;
      }
      const existingOnDisk = await this.disk.read(oldPath);
      if (existingOnDisk !== null) {
        const onDiskHash = sha256Hex(existingOnDisk);
        if (base.placeholder) {
          if (onDiskHash !== base.hash) {
            // Never delete user-modified placeholder bytes on disk
            this.emitPlaceholderNotice(oldPath);
            continue;
          }
        } else if (onDiskHash !== base.hash) {
          // Protect unmerged local/external edits on fetched files before removal (G4 / A3)
          if (base.kind === 'md') {
            const isExternal = !this.editor.isEditorOpen(oldPath);
            const doc = await this.mergeMarkdownToDoc(
              base.docId,
              decoder.decode(existingOnDisk),
              base,
              isExternal,
            );
            if (!docIdsInView.has(base.docId)) {
              // Remote delete while user edited locally: keep merged file on disk until A3 restores view
              const mergedBytes = encoder.encode(doc.getText('text').toString());
              const mergedHash = sha256Hex(mergedBytes);
              if (mergedHash !== onDiskHash) {
                this.editor.ignoreNext(oldPath);
                await this.disk.write(oldPath, mergedBytes);
              }
              await this.localStore.put<BaseRecord>('bases', oldPath, {
                ...base,
                hash: mergedHash,
                frontier: doc.frontiers(),
              });
              continue;
            }
          } else {
            this.vault.setBlob(base.docId, onDiskHash, existingOnDisk.length);
            await this.onStageBlob?.({
              docId: base.docId,
              blobHash: onDiskHash,
              blobBytes: new Uint8Array(existingOnDisk),
            });
            if (!docIdsInView.has(base.docId)) {
              await this.localStore.put<BaseRecord>('bases', oldPath, {
                ...base,
                hash: onDiskHash,
              });
              continue;
            }
          }
        }
      }
      if (existingOnDisk !== null) {
        this.editor.ignoreNext(oldPath);
        await this.disk.remove(oldPath);
      }
      await this.localStore.delete('bases', oldPath);
    }

    // Write or update files present in the view
    for (const [diskPath, entry] of view.entries.entries()) {
      const existingBase = basesByPath.get(diskPath);

      // Protect user-modified placeholder bytes on disk (G4)
      if (existingBase?.placeholder) {
        const currentBytes = await this.disk.read(diskPath);
        if (currentBytes !== null && sha256Hex(currentBytes) !== existingBase.hash) {
          this.emitPlaceholderNotice(diskPath);
          continue;
        }
      }

      let bytes: Uint8Array;
      let frontier: OpId[] | undefined;
      let placeholder: boolean;

      if (!entry.fetched) {
        bytes =
          entry.kind === 'md'
            ? notePlaceholder(entry.docId)
            : attachmentPlaceholder();
        frontier = undefined;
        placeholder = true;
      } else if (entry.kind === 'md') {
        // Protect unmerged local/external edits on disk before writing CRDT state (G4 / CUJ 4)
        if (existingBase && !existingBase.placeholder && existingBase.docId === entry.docId) {
          const currentBytes = await this.disk.read(diskPath);
          if (currentBytes !== null && sha256Hex(currentBytes) !== existingBase.hash) {
            const isExternal = !this.editor.isEditorOpen(diskPath);
            await this.mergeMarkdownToDoc(
              entry.docId,
              decoder.decode(currentBytes),
              existingBase,
              isExternal,
            );
          }
        }
        const doc = await this.noteStore.get(entry.docId);
        bytes = encoder.encode(doc.getText('text').toString());
        frontier = doc.frontiers();
        placeholder = false;
      } else {
        // Binary fetched file: preserve unmerged local/external edits on disk before overwriting
        if (existingBase && !existingBase.placeholder && existingBase.docId === entry.docId) {
          const currentBytes = await this.disk.read(diskPath);
          if (currentBytes !== null) {
            const currentHash = sha256Hex(currentBytes);
            if (currentHash !== existingBase.hash) {
              this.vault.setBlob(entry.docId, currentHash, currentBytes.length);
              await this.onStageBlob?.({
                docId: entry.docId,
                blobHash: currentHash,
                blobBytes: new Uint8Array(currentBytes),
              });
              await this.localStore.put<BaseRecord>('bases', diskPath, {
                ...existingBase,
                hash: currentHash,
              });
              continue;
            }
          }
        }
        const blobBytes = entry.blobHash && this.blobReader
          ? await this.blobReader(entry.blobHash)
          : null;
        if (blobBytes === null) {
          // If already on disk with matching hash, keep base as-is
          if (existingBase && !existingBase.placeholder && existingBase.hash === entry.blobHash) {
            continue;
          }
          continue;
        }
        bytes = blobBytes;
        frontier = undefined;
        placeholder = false;
      }

      const desiredHash = sha256Hex(bytes);

      if (
        existingBase &&
        existingBase.docId === entry.docId &&
        existingBase.placeholder === placeholder &&
        existingBase.hash === desiredHash
      ) {
        const onDisk = await this.disk.read(diskPath);
        if (onDisk !== null && sha256Hex(onDisk) === desiredHash) {
          // Update stored frontier if it advanced without changing rendered text
          if (frontier && (!existingBase.frontier || !frontiersEqual(existingBase.frontier, frontier))) {
            await this.localStore.put<BaseRecord>('bases', diskPath, {
              ...existingBase,
              frontier,
            });
          }
          continue;
        }
      }

      const { parent } = splitParentAndName(diskPath);
      if (parent.length > 0) {
        await this.disk.mkdir(parent);
      }

      this.editor.ignoreNext(diskPath);
      await this.disk.write(diskPath, bytes);
      await this.localStore.put<BaseRecord>('bases', diskPath, {
        path: diskPath,
        docId: entry.docId,
        kind: entry.kind,
        hash: desiredHash,
        frontier,
        placeholder,
      });
    }
  }

  private async mergeMarkdownToDoc(
    docId: string,
    diskText: string,
    base: BaseRecord,
    isExternal: boolean,
  ): Promise<LoroDoc> {
    const doc = await this.noteStore.get(docId);
    const currentFrontiers = doc.frontiers();

    if (!base.frontier || frontiersEqual(currentFrontiers, base.frontier)) {
      doc.getText('text').update(diskText);
      if (isExternal) {
        doc.setNextCommitMessage('external edit');
      }
      doc.commit();
      return doc;
    }

    // Remote changes arrived after the file was last written: 3-way merge via forkAt
    const fork = doc.forkAt(base.frontier);
    fork.setRecordTimestamp(true);
    const forkVersionBefore = fork.version();
    const mainPeerStr = this.noteStore.peerId.toString() as `${number}`;

    let bridgeK: number | undefined;
    if (fork.version().get(mainPeerStr) === doc.version().get(mainPeerStr)) {
      fork.setPeerId(this.noteStore.peerId);
    } else {
      const picked = this.pickBridgePeer(doc);
      fork.setPeerId(picked.peer);
      bridgeK = picked.k;
    }

    fork.getText('text').update(diskText);
    if (isExternal) {
      fork.setNextCommitMessage('external edit');
    }
    fork.commit();

    const forkOps = fork.export({ mode: 'update', from: forkVersionBefore });
    return this.noteStore.importLocalFork(docId, forkOps, bridgeK);
  }

  /**
   * Disk → CRDT for a single path change.
   */
  async onDiskChange(
    path: string,
    opts?: { forceExternal?: boolean },
  ): Promise<void> {
    if (!this.filter.isSyncable(path)) {
      return;
    }

    const bytes = await this.disk.read(path);
    const base = await this.localStore.get<BaseRecord>('bases', path);

    if (bytes === null) {
      if (base && !base.placeholder) {
        this.vault.softDelete(base.docId, this.deviceId);
        this.onSoftDelete?.(base.docId);
        await this.localStore.delete('bases', path);
      } else if (base && base.placeholder) {
        await this.localStore.delete('bases', path);
      }
      return;
    }

    const hash = sha256Hex(bytes);
    if (base && base.hash === hash) {
      return;
    }

    // Strict read-only placeholder enforcement (G4)
    if (base && base.placeholder) {
      this.emitPlaceholderNotice(path);
      return;
    }

    if (!base) {
      // Newly created file on disk
      const isMd = isMarkdownPath(path);
      if (isMd && isPlaceholderFrontmatter(bytes)) {
        // Ignore copied placeholder boilerplate
        return;
      }

      const kind: DocKind = isMd ? 'md' : 'binary';
      const docId = docIdFor(this.vaultId, path, this.vault.getAllRegistryIds());
      this.vault.createFile(path, kind, docId);

      if (kind === 'md') {
        const text = decoder.decode(bytes);
        const gen = genesisUpdate(docId, text);
        const doc = await this.noteStore.applyGenesis(docId, gen.bytes);
        this.onFetched?.(docId);
        await this.localStore.put<BaseRecord>('bases', path, {
          path,
          docId,
          kind,
          hash,
          frontier: doc.frontiers(),
          placeholder: false,
        });
      } else {
        this.vault.setBlob(docId, hash, bytes.length);
        await this.onStageBlob?.({
          docId,
          blobHash: hash,
          blobBytes: new Uint8Array(bytes),
        });
        this.onFetched?.(docId);
        await this.localStore.put<BaseRecord>('bases', path, {
          path,
          docId,
          kind,
          hash,
          placeholder: false,
        });
      }
      return;
    }

    // Modified fetched file
    const isExternal = opts?.forceExternal === true || !this.editor.isEditorOpen(path);

    if (base.kind === 'md') {
      const diskText = decoder.decode(bytes);
      const doc = await this.mergeMarkdownToDoc(base.docId, diskText, base, isExternal);
      const mergedText = doc.getText('text').toString();
      const mergedBytes = encoder.encode(mergedText);
      const mergedHash = sha256Hex(mergedBytes);

      if (mergedHash !== hash) {
        this.editor.ignoreNext(path);
        await this.disk.write(path, mergedBytes);
      }

      await this.localStore.put<BaseRecord>('bases', path, {
        ...base,
        hash: mergedHash,
        frontier: doc.frontiers(),
      });
    } else {
      this.vault.setBlob(base.docId, hash, bytes.length);
      await this.onStageBlob?.({
        docId: base.docId,
        blobHash: hash,
        blobBytes: new Uint8Array(bytes),
      });
      await this.localStore.put<BaseRecord>('bases', path, {
        ...base,
        hash,
      });
    }
  }

  /**
   * Reconciles a batch of watcher events, handling explicit Obsidian renames
   * and A5 exact-hash rename detection for paired delete+create events.
   */
  async onDiskBatch(
    events: DiskEvent[],
    opts?: { forceExternal?: boolean },
  ): Promise<void> {
    const candidatePaths = new Set<string>();

    // Handle explicit Obsidian rename events directly when base exists
    for (const ev of events) {
      if (ev.type === 'rename' && ev.oldPath) {
        if (!this.filter.isSyncable(ev.oldPath) || !this.filter.isSyncable(ev.path)) {
          continue;
        }
        const base = await this.localStore.get<BaseRecord>('bases', ev.oldPath);
        if (base) {
          const nodeId = this.findCanonicalNodeId(base.docId);
          if (nodeId) {
            const { parent, name } = splitParentAndName(ev.path);
            this.vault.move(nodeId, parent, name);
            await this.localStore.delete('bases', ev.oldPath);
            await this.localStore.put<BaseRecord>('bases', ev.path, {
              ...base,
              path: ev.path,
            });
            continue;
          }
        }
        candidatePaths.add(ev.oldPath);
        candidatePaths.add(ev.path);
      } else {
        candidatePaths.add(ev.path);
      }
    }

    await this.reconcilePaths(Array.from(candidatePaths), opts);
  }

  /**
   * Scans all files on disk against stored `bases` at startup (CUJ 4 / A5).
   * All detected modifications are tagged `"external edit"`.
   */
  async startupScan(): Promise<void> {
    const diskFiles = await this.disk.list();
    const baseEntries = await this.localStore.entries<BaseRecord>('bases');

    const allPaths = new Set<string>();
    for (const f of diskFiles) {
      allPaths.add(f.path);
    }
    for (const [p] of baseEntries) {
      allPaths.add(p);
    }

    await this.reconcilePaths(Array.from(allPaths), { forceExternal: true });
  }

  private async reconcilePaths(
    paths: string[],
    opts?: { forceExternal?: boolean },
  ): Promise<void> {
    const disappeared: BaseRecord[] = [];
    const appeared: AppearedFile[] = [];
    const modified: string[] = [];

    for (const path of paths) {
      if (!this.filter.isSyncable(path)) {
        continue;
      }
      const base = await this.localStore.get<BaseRecord>('bases', path);
      const bytes = await this.disk.read(path);

      if (base && bytes === null) {
        if (!base.placeholder) {
          disappeared.push(base);
        } else {
          await this.localStore.delete('bases', path);
        }
      } else if (!base && bytes !== null) {
        if (isMarkdownPath(path) && isPlaceholderFrontmatter(bytes)) {
          continue;
        }
        appeared.push({ path, hash: sha256Hex(bytes) });
      } else if (base && bytes !== null) {
        const hash = sha256Hex(bytes);
        if (hash !== base.hash) {
          modified.push(path);
        }
      }
    }

    // A5 exact-hash rename detection across disappeared and appeared paths
    const { renames, deletes, creates } = detectRenames(disappeared, appeared);

    for (const r of renames) {
      const nodeId = this.findCanonicalNodeId(r.base.docId);
      if (nodeId) {
        const { parent, name } = splitParentAndName(r.newPath);
        this.vault.move(nodeId, parent, name);
        await this.localStore.delete('bases', r.base.path);
        await this.localStore.put<BaseRecord>('bases', r.newPath, {
          ...r.base,
          path: r.newPath,
        });
      } else {
        deletes.push(r.base);
        creates.push({ path: r.newPath, hash: r.hash });
      }
    }

    for (const del of deletes) {
      this.vault.softDelete(del.docId, this.deviceId);
      this.onSoftDelete?.(del.docId);
      await this.localStore.delete('bases', del.path);
    }

    for (const create of creates) {
      await this.onDiskChange(create.path, opts);
    }

    for (const modPath of modified) {
      await this.onDiskChange(modPath, opts);
    }
  }
}
