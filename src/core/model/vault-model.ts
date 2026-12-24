import { LoroDoc, LoroMap, LoroTree, OpId, TreeID, VersionVector } from 'loro-crdt';
import type { DevicePlatform } from '../history/device-names';
import { normalizePathKey } from './doc-id';

export type DocKind = 'md' | 'binary';
export type TreeNodeKind = 'file' | 'folder';

export interface DeviceProfile {
  peerId: string;
  name: string;
  platform: DevicePlatform;
  updatedAt: number;
}

export interface DeleteRecord {
  lamport: number;
  seenEdits: Record<string, number>;
}

export interface RegistryEntrySnapshot {
  docId: string;
  kind: DocKind;
  blobHash?: string;
  size?: number;
  createdLamport: number;
  deleted: Record<string, DeleteRecord>;
  lastEdit: Record<string, number>;
}

export interface VaultTreeNode {
  id: TreeID;
  parentId: TreeID | undefined;
  name: string;
  docId?: string;
  kind: TreeNodeKind;
  createdLamport: number;
  createdPeer: string;
  deleted: boolean;
}

function splitPath(path: string): string[] {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (normalized.length === 0) {
    return [];
  }
  return normalized.split('/').filter((seg) => seg.length > 0);
}

function readRecordOfNumbers(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw === null || typeof raw !== 'object') {
    return out;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    }
  }
  return out;
}

function readDeleteRecords(raw: unknown): Record<string, DeleteRecord> {
  const out: Record<string, DeleteRecord> = {};
  if (raw === null || typeof raw !== 'object') {
    return out;
  }
  for (const [deviceId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (entry !== null && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const lamport = typeof rec.lamport === 'number' ? rec.lamport : 0;
      const seenEdits = readRecordOfNumbers(rec.seenEdits);
      out[deviceId] = { lamport, seenEdits };
    }
  }
  return out;
}

/**
 * Owns the vault `LoroDoc` (`VAULT_DOC_ID = 'vault'`) containing `tree`
 * (`LoroTree`) and `registry` (`LoroMap<docId, LoroMap>`).
 *
 * Invariants:
 * - Never calls `tree.delete` or removes entries from `registry` (A3 / A2).
 * - All read accessors are strictly side-effect-free so `computeView` is pure.
 */
export class VaultModel {
  private readonly loroDoc: LoroDoc;
  private readonly tree: LoroTree;
  private readonly registry: LoroMap;
  private readonly devices: LoroMap;
  private readonly peerIdStr: string;
  private lamportCursor = 0;

  constructor(peerId: bigint, initialBytes?: Uint8Array) {
    this.loroDoc = new LoroDoc();
    this.loroDoc.setPeerId(peerId);
    this.loroDoc.setRecordTimestamp(false);
    this.peerIdStr = peerId.toString();

    if (initialBytes && initialBytes.length > 0) {
      this.loroDoc.import(initialBytes);
      this.syncLamportFromDoc();
    }

    this.tree = this.loroDoc.getTree('tree');
    this.registry = this.loroDoc.getMap('registry');
    this.devices = this.loroDoc.getMap('devices');
  }

  get doc(): LoroDoc {
    return this.loroDoc;
  }

  get peerId(): string {
    return this.peerIdStr;
  }

  private syncLamportFromDoc(): void {
    for (const opId of this.loroDoc.oplogFrontiers()) {
      const change = this.loroDoc.getChangeAt(opId);
      const end = change.lamport + change.length;
      if (end > this.lamportCursor) {
        this.lamportCursor = end;
      }
    }
  }

  private nextLamport(): number {
    this.lamportCursor += 1;
    return this.lamportCursor;
  }

  private ensureFolderChain(segments: string[], createdPeer: string): TreeID | undefined {
    let parentId: TreeID | undefined = undefined;
    for (const seg of segments) {
      const segKey = normalizePathKey(seg);
      const existing = this.findLiveFolder(parentId, segKey);
      if (existing) {
        parentId = existing;
        continue;
      }
      const node = this.tree.createNode(parentId);
      const lamport = this.nextLamport();
      node.data.set('name', seg);
      node.data.set('kind', 'folder');
      node.data.set('createdLamport', lamport);
      node.data.set('createdPeer', createdPeer);
      node.data.set('deleted', false);
      parentId = node.id;
    }
    return parentId;
  }

  private findLiveFolder(parentId: TreeID | undefined, foldedName: string): TreeID | undefined {
    let best: { id: TreeID; lamport: number; peer: string } | undefined;
    for (const node of this.tree.nodes()) {
      const nodeParent = node.parent()?.id;
      if (nodeParent !== parentId) {
        continue;
      }
      const data = node.data.toJSON() as Record<string, unknown>;
      if (data.kind !== 'folder' || data.deleted === true) {
        continue;
      }
      const name = typeof data.name === 'string' ? data.name : '';
      if (normalizePathKey(name) !== foldedName) {
        continue;
      }
      const lamport = typeof data.createdLamport === 'number' ? data.createdLamport : 0;
      const peer = typeof data.createdPeer === 'string' ? data.createdPeer : '';
      if (
        !best ||
        lamport < best.lamport ||
        (lamport === best.lamport && peer < best.peer)
      ) {
        best = { id: node.id, lamport, peer };
      }
    }
    return best?.id;
  }

  private metaMap(docId: string): LoroMap {
    return this.loroDoc.getMap(`reg:meta:${docId}`);
  }

  private deletedMap(docId: string): LoroMap {
    return this.loroDoc.getMap(`reg:del:${docId}`);
  }

  private lastEditMap(docId: string): LoroMap {
    return this.loroDoc.getMap(`reg:edit:${docId}`);
  }

  /**
   * Uses deterministic root LoroMaps (`reg:meta:<docId>`, `reg:del:<docId>`,
   * `reg:edit:<docId>`) rather than nested `registry.setContainer(docId, new LoroMap())`
   * so concurrent offline creates of the same `docId` (A2 / CUJ 3) never
   * clobber each other's `deleted`, `lastEdit`, or `blobHash` entries under LWW.
   */
  private ensureRegistryEntry(docId: string, kind: DocKind, lamport: number): void {
    const alreadyExists = this.registry.get(docId) !== undefined;
    if (!alreadyExists) {
      this.registry.set(docId, true);
    }
    const meta = this.metaMap(docId);
    if (meta.get('kind') === undefined) {
      meta.set('kind', kind);
    }
    if (meta.get('createdLamport') === undefined) {
      meta.set('createdLamport', lamport);
    }
  }

  createFile(
    path: string,
    kind: DocKind,
    docId: string,
    createdPeer: string = this.peerIdStr,
  ): TreeID {
    const segments = splitPath(path);
    if (segments.length === 0) {
      throw new Error('File path must not be empty');
    }
    const fileName = segments[segments.length - 1];
    const folderSegments = segments.slice(0, -1);

    const parentId = this.ensureFolderChain(folderSegments, createdPeer);
    const lamport = this.nextLamport();
    const node = this.tree.createNode(parentId);
    node.data.set('name', fileName);
    node.data.set('docId', docId);
    node.data.set('kind', 'file');
    node.data.set('createdLamport', lamport);
    node.data.set('createdPeer', createdPeer);

    this.ensureRegistryEntry(docId, kind, lamport);
    this.loroDoc.commit();
    return node.id;
  }

  createFolder(path: string, createdPeer: string = this.peerIdStr): TreeID {
    const segments = splitPath(path);
    if (segments.length === 0) {
      throw new Error('Folder path must not be empty');
    }
    const id = this.ensureFolderChain(segments, createdPeer);
    this.loroDoc.commit();
    if (!id) {
      throw new Error(`Failed to create folder for path: ${path}`);
    }
    return id;
  }

  move(nodeId: TreeID, newParentPath: string, newName: string): void {
    const node = this.tree.getNodeByID(nodeId);
    if (!node) {
      throw new Error(`Tree node not found: ${nodeId}`);
    }
    const folderSegments = splitPath(newParentPath);
    const newParentId =
      folderSegments.length > 0
        ? this.ensureFolderChain(folderSegments, this.peerIdStr)
        : undefined;

    this.tree.move(nodeId, newParentId);
    node.data.set('name', newName);
    this.loroDoc.commit();
  }

  softDelete(docId: string, deviceId: string): void {
    if (!this.hasDocId(docId)) {
      throw new Error(`Registry entry not found for docId: ${docId}`);
    }
    const seenEdits = readRecordOfNumbers(this.lastEditMap(docId).toJSON());
    const lamport = this.nextLamport();

    this.deletedMap(docId).set(deviceId, { lamport, seenEdits });
    this.loroDoc.commit();
  }

  softDeleteFolder(nodeId: TreeID): void {
    const node = this.tree.getNodeByID(nodeId);
    if (!node) {
      throw new Error(`Folder node not found: ${nodeId}`);
    }
    node.data.set('deleted', true);
    this.loroDoc.commit();
  }

  incrementLastEdit(docId: string, deviceId: string): number {
    if (!this.hasDocId(docId)) {
      throw new Error(`Registry entry not found for docId: ${docId}`);
    }
    const lastEditMap = this.lastEditMap(docId);
    const currentRaw = lastEditMap.get(deviceId);
    const current = typeof currentRaw === 'number' && Number.isFinite(currentRaw) ? currentRaw : 0;
    const next = current + 1;
    lastEditMap.set(deviceId, next);
    this.loroDoc.commit();
    return next;
  }

  setBlob(docId: string, hash: string, size: number): void {
    if (!this.hasDocId(docId)) {
      throw new Error(`Registry entry not found for docId: ${docId}`);
    }
    const meta = this.metaMap(docId);
    meta.set('blobHash', hash);
    meta.set('size', size);
    this.loroDoc.commit();
  }

  /**
   * Records or updates the cosmetic display profile (name + platform) for a Loro peer ID.
   * No-ops and returns `false` if the stored name and platform are already identical.
   */
  setDeviceProfile(
    peerId: string,
    name: string,
    platform: DevicePlatform,
    updatedAt: number,
  ): boolean {
    const trimmedPeer = peerId.trim();
    const trimmedName = name.trim();
    if (trimmedPeer.length === 0 || trimmedName.length === 0) {
      return false;
    }

    const existing = this.getDeviceProfile(trimmedPeer);
    if (existing && existing.name === trimmedName && existing.platform === platform) {
      return false;
    }

    this.devices.set(trimmedPeer, {
      name: trimmedName,
      platform,
      updatedAt,
    });
    this.loroDoc.setNextCommitMessage('Updated device name');
    this.loroDoc.commit();
    return true;
  }

  getDeviceProfile(peerId: string): DeviceProfile | undefined {
    const trimmedPeer = peerId.trim();
    if (trimmedPeer.length === 0) {
      return undefined;
    }
    const raw = this.devices.get(trimmedPeer);
    if (raw === null || typeof raw !== 'object') {
      return undefined;
    }
    const rec = raw as Record<string, unknown>;
    if (typeof rec.name !== 'string' || rec.name.trim().length === 0) {
      return undefined;
    }
    const platform: DevicePlatform = rec.platform === 'mobile' ? 'mobile' : 'desktop';
    const updatedAt =
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
    return {
      peerId: trimmedPeer,
      name: rec.name.trim(),
      platform,
      updatedAt,
    };
  }

  getAllDeviceProfiles(): Map<string, DeviceProfile> {
    const out = new Map<string, DeviceProfile>();
    const raw = this.devices.toJSON();
    if (raw === null || typeof raw !== 'object') {
      return out;
    }
    for (const peerId of Object.keys(raw as Record<string, unknown>)) {
      const profile = this.getDeviceProfile(peerId);
      if (profile) {
        out.set(peerId, profile);
      }
    }
    return out;
  }

  hasDocId(docId: string): boolean {
    return this.registry.get(docId) !== undefined;
  }

  getAllRegistryIds(): Set<string> {
    return new Set(this.registry.keys());
  }

  getRegistryEntry(docId: string): RegistryEntrySnapshot | undefined {
    if (!this.hasDocId(docId)) {
      return undefined;
    }
    const obj = this.metaMap(docId).toJSON() as Record<string, unknown>;
    const kind: DocKind = obj.kind === 'binary' ? 'binary' : 'md';
    return {
      docId,
      kind,
      blobHash: typeof obj.blobHash === 'string' ? obj.blobHash : undefined,
      size: typeof obj.size === 'number' ? obj.size : undefined,
      createdLamport: typeof obj.createdLamport === 'number' ? obj.createdLamport : 0,
      deleted: readDeleteRecords(this.deletedMap(docId).toJSON()),
      lastEdit: readRecordOfNumbers(this.lastEditMap(docId).toJSON()),
    };
  }

  getTreeNodes(): VaultTreeNode[] {
    const out: VaultTreeNode[] = [];
    for (const node of this.tree.nodes()) {
      const data = node.data.toJSON() as Record<string, unknown>;
      const kind: TreeNodeKind = data.kind === 'folder' ? 'folder' : 'file';
      out.push({
        id: node.id,
        parentId: node.parent()?.id,
        name: typeof data.name === 'string' ? data.name : '',
        docId: typeof data.docId === 'string' ? data.docId : undefined,
        kind,
        createdLamport: typeof data.createdLamport === 'number' ? data.createdLamport : 0,
        createdPeer: typeof data.createdPeer === 'string' ? data.createdPeer : '',
        deleted: data.deleted === true,
      });
    }
    return out;
  }

  export(mode: 'snapshot' | 'update' = 'snapshot', from?: VersionVector): Uint8Array {
    if (mode === 'update') {
      return from
        ? this.loroDoc.export({ mode: 'update', from })
        : this.loroDoc.export({ mode: 'update' });
    }
    return this.loroDoc.export({ mode: 'snapshot' });
  }

  import(bytes: Uint8Array): void {
    if (bytes.length === 0) {
      return;
    }
    this.loroDoc.import(bytes);
    this.syncLamportFromDoc();
  }

  importBatch(batches: Uint8Array[]): void {
    const nonEmpty = batches.filter((b) => b.length > 0);
    if (nonEmpty.length === 0) {
      return;
    }
    this.loroDoc.importBatch(nonEmpty);
    this.syncLamportFromDoc();
  }

  subscribeLocalUpdates(cb: (bytes: Uint8Array) => void): () => void {
    return this.loroDoc.subscribeLocalUpdates((bytes) => {
      cb(bytes);
    });
  }

  version(): VersionVector {
    return this.loroDoc.version();
  }

  frontiers(): OpId[] {
    return this.loroDoc.frontiers();
  }
}
