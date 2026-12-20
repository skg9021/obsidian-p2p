import { TreeID } from 'loro-crdt';
import { normalizePathKey } from './doc-id';
import { DocKind, RegistryEntrySnapshot, VaultModel, VaultTreeNode } from './vault-model';

export interface ViewEntry {
  diskPath: string;
  docId: string;
  nodeId: TreeID;
  kind: DocKind;
  blobHash?: string;
  fetched: boolean;
}

export type ViewNoticeKind = 'restored' | 'merged-create';

export interface ViewNotice {
  kind: ViewNoticeKind;
  docId: string;
  diskPath: string;
  message: string;
}

export interface DocViewState {
  visible: boolean;
  nodeCount: number;
  restored: boolean;
}

export interface ComputedView {
  entries: Map<string, ViewEntry>;
  folders: Set<string>;
  notices: ViewNotice[];
  readonly docStates: ReadonlyMap<string, DocViewState>;
}

function comparePeer(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA && numericB) {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  }
  return a < b ? -1 : 1;
}

function compareNodeOrder(a: VaultTreeNode, b: VaultTreeNode): number {
  if (a.createdLamport !== b.createdLamport) {
    return a.createdLamport - b.createdLamport;
  }
  const peerCmp = comparePeer(a.createdPeer, b.createdPeer);
  if (peerCmp !== 0) {
    return peerCmp;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function withCollisionSuffix(name: string, n: number): string {
  const lastDot = name.lastIndexOf('.');
  if (lastDot > 0) {
    return `${name.slice(0, lastDot)} (${n})${name.slice(lastDot)}`;
  }
  return `${name} (${n})`;
}

function evaluateVisibility(entry: RegistryEntrySnapshot): {
  visible: boolean;
  restored: boolean;
} {
  const deleteRecords = Object.values(entry.deleted);
  if (deleteRecords.length === 0) {
    return { visible: true, restored: false };
  }

  for (const [deviceId, editSeq] of Object.entries(entry.lastEdit)) {
    let maxSeen = 0;
    for (const del of deleteRecords) {
      const seen = del.seenEdits[deviceId] ?? 0;
      if (seen > maxSeen) {
        maxSeen = seen;
      }
    }
    if (editSeq > maxSeen) {
      return { visible: true, restored: true };
    }
  }

  return { visible: false, restored: false };
}

/**
 * Pure tree-view projection (A1, A2, A3, A4).
 *
 * Reads `vault` without ever mutating it. Every device with the same vault
 * state computes the exact same disk paths and collision suffixes.
 */
export function computeView(
  vault: VaultModel,
  fetched: ReadonlySet<string>,
  previousView?: ComputedView,
): ComputedView {
  const nodes = vault.getTreeNodes();
  const nodeById = new Map<TreeID, VaultTreeNode>();
  for (const node of nodes) {
    nodeById.set(node.id, node);
  }

  // Resolve folder node chains into folded paths and pick canonical display
  // casing per folded folder path by lowest (createdLamport, createdPeer).
  const folderDisplayByFolded = new Map<string, { display: string; winner: VaultTreeNode }>();
  const explicitLiveFolders = new Set<string>();

  const resolveFolderChain = (
    folderId: TreeID | undefined,
  ): { folded: string; segments: Array<{ folded: string; display: string; node: VaultTreeNode }> } => {
    const chain: VaultTreeNode[] = [];
    const visited = new Set<TreeID>();
    let cur = folderId;
    while (cur !== undefined && !visited.has(cur)) {
      visited.add(cur);
      const n = nodeById.get(cur);
      if (!n || n.kind !== 'folder') {
        break;
      }
      chain.push(n);
      cur = n.parentId;
    }
    chain.reverse();

    const segments: Array<{ folded: string; display: string; node: VaultTreeNode }> = [];
    let foldedAcc = '';
    for (const segNode of chain) {
      const segFolded = normalizePathKey(segNode.name);
      foldedAcc = foldedAcc ? `${foldedAcc}/${segFolded}` : segFolded;
      segments.push({ folded: foldedAcc, display: segNode.name, node: segNode });
    }
    return { folded: foldedAcc, segments };
  };

  for (const node of nodes) {
    if (node.kind !== 'folder' || node.name.length === 0) {
      continue;
    }
    const { folded, segments } = resolveFolderChain(node.id);
    for (const seg of segments) {
      const existing = folderDisplayByFolded.get(seg.folded);
      if (!existing || compareNodeOrder(seg.node, existing.winner) < 0) {
        folderDisplayByFolded.set(seg.folded, { display: seg.display, winner: seg.node });
      }
    }
    const hasDeletedAncestor = segments.some((seg) => seg.node.deleted);
    if (!hasDeletedAncestor && folded.length > 0) {
      explicitLiveFolders.add(folded);
    }
  }

  const canonicalFolderPath = (foldedPath: string): string => {
    if (foldedPath.length === 0) {
      return '';
    }
    const parts = foldedPath.split('/');
    const displayParts: string[] = [];
    let acc = '';
    for (const p of parts) {
      acc = acc ? `${acc}/${p}` : p;
      const entry = folderDisplayByFolded.get(acc);
      displayParts.push(entry ? entry.display : p);
    }
    return displayParts.join('/');
  };

  // Step 1–3: Group all file nodes globally by docId (A2), evaluate visibility (A3),
  // and select canonical node per docId by lowest (createdLamport, createdPeer).
  const fileNodesByDoc = new Map<string, VaultTreeNode[]>();
  for (const node of nodes) {
    if (node.kind !== 'file' || !node.docId) {
      continue;
    }
    const list = fileNodesByDoc.get(node.docId);
    if (list) {
      list.push(node);
    } else {
      fileNodesByDoc.set(node.docId, [node]);
    }
  }

  interface CandidateFile {
    docId: string;
    canonicalNode: VaultTreeNode;
    nodeCount: number;
    registry: RegistryEntrySnapshot;
    restored: boolean;
    parentFolded: string;
    nameFolded: string;
  }

  const docStates = new Map<string, DocViewState>();
  const visibleCandidates: CandidateFile[] = [];

  for (const [docId, docNodes] of fileNodesByDoc.entries()) {
    const reg = vault.getRegistryEntry(docId);
    if (!reg) {
      docStates.set(docId, { visible: false, nodeCount: docNodes.length, restored: false });
      continue;
    }
    const { visible, restored } = evaluateVisibility(reg);
    docStates.set(docId, { visible, nodeCount: docNodes.length, restored });
    if (!visible) {
      continue;
    }

    docNodes.sort(compareNodeOrder);
    const canonicalNode = docNodes[0];
    const parentFolded = resolveFolderChain(canonicalNode.parentId).folded;
    const nameFolded = normalizePathKey(canonicalNode.name);

    visibleCandidates.push({
      docId,
      canonicalNode,
      nodeCount: docNodes.length,
      registry: reg,
      restored,
      parentFolded,
      nameFolded,
    });
  }

  // Step 4: Group visible files under each parent by folded name for A4 collision suffixes.
  const byParent = new Map<string, CandidateFile[]>();
  for (const candidate of visibleCandidates) {
    const list = byParent.get(candidate.parentFolded);
    if (list) {
      list.push(candidate);
    } else {
      byParent.set(candidate.parentFolded, [candidate]);
    }
  }

  const entries = new Map<string, ViewEntry>();
  const notices: ViewNotice[] = [];
  const folders = new Set<string>();

  for (const [parentFolded, siblings] of byParent.entries()) {
    // Group siblings by folded name
    const byName = new Map<string, CandidateFile[]>();
    for (const item of siblings) {
      const group = byName.get(item.nameFolded);
      if (group) {
        group.push(item);
      } else {
        byName.set(item.nameFolded, [item]);
      }
    }

    // Reserve base names first (winners of each name group), then assign collision
    // suffixes without clobbering any existing file in the same parent.
    const usedFoldedNames = new Set<string>();
    const assigned = new Map<string, string>(); // docId -> final display name

    const sortedGroups = Array.from(byName.entries()).sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
    );

    for (const [foldedName, group] of sortedGroups) {
      group.sort((a, b) => {
        const cmp = compareNodeOrder(a.canonicalNode, b.canonicalNode);
        if (cmp !== 0) {
          return cmp;
        }
        return a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0;
      });
      assigned.set(group[0].docId, group[0].canonicalNode.name);
      usedFoldedNames.add(foldedName);
    }

    for (const [, group] of sortedGroups) {
      for (let i = 1; i < group.length; i++) {
        const item = group[i];
        let suffix = 2;
        let candidateName = withCollisionSuffix(item.canonicalNode.name, suffix);
        while (usedFoldedNames.has(normalizePathKey(candidateName))) {
          suffix += 1;
          candidateName = withCollisionSuffix(item.canonicalNode.name, suffix);
        }
        assigned.set(item.docId, candidateName);
        usedFoldedNames.add(normalizePathKey(candidateName));
      }
    }

    const parentDisplay = canonicalFolderPath(parentFolded);

    // Record visible ancestor folders for files in this parent
    if (parentDisplay.length > 0) {
      const parts = parentDisplay.split('/');
      let acc = '';
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        folders.add(acc);
      }
    }

    for (const item of siblings) {
      const finalName = assigned.get(item.docId) ?? item.canonicalNode.name;
      const diskPath = parentDisplay.length > 0 ? `${parentDisplay}/${finalName}` : finalName;

      entries.set(diskPath, {
        diskPath,
        docId: item.docId,
        nodeId: item.canonicalNode.id,
        kind: item.registry.kind,
        blobHash: item.registry.blobHash,
        fetched: fetched.has(item.docId),
      });

      // Emit transition-only notices (never on initial load when previousView is omitted)
      if (previousView) {
        const prev = previousView.docStates.get(item.docId);
        if (item.restored && (!prev || !prev.visible)) {
          notices.push({
            kind: 'restored',
            docId: item.docId,
            diskPath,
            message: `${finalName} was restored because it was edited on another device after being deleted.`,
          });
        }
        if (prev && prev.nodeCount === 1 && item.nodeCount >= 2) {
          notices.push({
            kind: 'merged-create',
            docId: item.docId,
            diskPath,
            message: 'Merged: created on 2 devices.',
          });
        }
      }
    }
  }

  // Step 5: Include explicitly created non-deleted folders
  for (const folded of explicitLiveFolders) {
    const display = canonicalFolderPath(folded);
    if (display.length > 0) {
      const parts = display.split('/');
      let acc = '';
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part;
        folders.add(acc);
      }
    }
  }

  return {
    entries,
    folders,
    notices,
    docStates,
  };
}
