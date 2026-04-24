---
title: Architecture Decision — Canvas CRDT Data Model
date: 2026-04-25
context: gsd-explore session — Canvas collaboration design and LoroTree vs LoroMap evaluation
references:
  - Relay plugin (No-Instructions/Relay): src/Canvas.ts, src/CanvasPlugin.ts
  - Obsidian Canvas spec: https://github.com/obsidianmd/obsidian-api
---

# Canvas CRDT Data Model

## Goal

Enable Miro-like collaborative editing on Obsidian `.canvas` files:
- Concurrent card moves (user A moves card, user B edits same card's text)
- Concurrent structural edits (add node, delete node, add edge)
- Real-time card text editing (character-level CRDT)
- Group-aware layout

---

## Decision: LoroMap for Canvas (not LoroTree)

### Options Evaluated

#### Option A: LoroTree for canvas group hierarchy + LoroMap for node data
The argument: LoroTree gives CRDT-safe concurrent group membership (move card to group A vs
group B resolves deterministically). Consistent with vault model.

**Rejected because:**
1. **Obsidian Canvas JSON has no `parentId` field.** Group membership is determined purely by
   spatial containment — a card is "in" a group if its bounding box falls inside the group
   node's bounding box. There is no explicit parent-child relationship in the `.canvas` file
   format. A LoroTree hierarchy would have no canonical field to serialize into.
2. **Two-ID problem.** Every canvas node would have both a Canvas UUID (what Obsidian uses)
   and a LoroTree node ID. Maintaining this bidirectional mapping across peers adds complexity
   with no API-level payoff since the Canvas API only works with Canvas UUIDs.
3. **Active LoroTree bug surface.** Recent development has been dominated by LoroTree bugs
   (zombie nodes, `TreeID not found` crashes, tombstone path collisions). Adding LoroTree to
   Canvas doubles this surface area while the vault tree is still being hardened.
4. **YAGNI.** Nested canvas groups are not in the current Obsidian Canvas spec. The complexity
   cost is real today; the benefit is hypothetical. If Obsidian ever adds explicit `parentId`
   to the Canvas spec, the migration path is: add one field to the LoroMap entry.

#### Option B: LoroMap for all canvas data (CHOSEN)
Match the actual data model of the system being integrated with.
- Canvas JSON is flat. LoroMap is flat. They align.
- One identity per node (Canvas UUID = LoroMap key). No mapping complexity.
- Group membership stays spatial (the Canvas API's model), not stored in CRDT.

---

## Chosen Data Model

One `LoroDoc` per `.canvas` file. No subdocs. Internally:

```
CanvasLoroDoc
  ├── getMap("nodes")         → LoroMap<canvasId, CanvasNodeData>
  │     key: Canvas UUID      (e.g. "abc123def")
  │     value: { x, y, width, height, type, color, label?, file?, url? }
  │     NOTE: "text" field is intentionally EXCLUDED from map value
  │           (text lives in LoroText below for char-level CRDT)
  │
  ├── getMap("edges")         → LoroMap<edgeId, CanvasEdgeData>
  │     key: Canvas edge UUID
  │     value: { id, fromNode, toNode, fromSide, toSide, color?, label? }
  │
  └── getText(canvasNodeId)   → LoroText per text card
        key: Canvas node UUID (same UUID as in the nodes map)
        Named LoroText containers on the root doc, one per text-type node
```

### Why this split between LoroMap and LoroText

- **Node metadata** (position, size, type, color): LWW via `LoroMap.set()` is correct.
  If two users simultaneously move the same card, the last position written wins — this is
  the expected and desired behaviour for layout.

- **Text card content**: `LoroText` gives character-level CRDT. If two users type in the
  same card simultaneously, both edits converge without losing keystrokes. LWW on a text
  field would cause lost keystrokes on concurrent edits.

---

## Obsidian Canvas API Hooks

Sourced from Relay (No-Instructions/Relay) — this is proven to work in production.

### Local canvas changes → CRDT

Monkey-patch two canvas methods to intercept when Obsidian saves the canvas state:

```typescript
getPatcher().patch(canvas, {
  // Fires when user makes any canvas change (node move, resize, text edit, etc.)
  requestSave(old) {
    return function() {
      const res = old.call(this);
      canvasDoc.applyFromView(view.canvas.getData()); // read Obsidian state → write to CRDT
      return res;
    };
  },
  // Fires on undo/redo
  applyHistory(old) {
    return function(data) {
      const res = old.call(this, data);
      canvasDoc.applyFromView(view.canvas.getData());
      return res;
    };
  },
});
```

### CRDT changes → local canvas

Observe LoroMap changes and push to the canvas view:

```typescript
// Node/edge structure changes
canvasDoc.getMap("nodes").subscribe((event) => {
  const exported = canvasDoc.exportCanvasData();
  canvas.importData(exported, true);  // merge=true preserves local state
  canvas.requestSave();
});

// Text card content changes (real-time, per card)
canvasDoc.getText(nodeId).subscribe((event) => {
  const node = canvas.nodes.get(nodeId);
  if (node) {
    node.setText(canvasDoc.getText(nodeId).toString());
    canvas.markDirty(node);
  }
});
```

### Obsidian Canvas API surface used

| Method | Purpose |
|---|---|
| `view.canvas.getData()` | Read current canvas state as CanvasData JSON |
| `canvas.importData(data, merge)` | Apply canvas data (merge=true for CRDT) |
| `canvas.requestSave()` | Trigger Obsidian to write to disk |
| `canvas.markDirty(node)` | Force re-render of a node |
| `canvas.markMoved(node)` | Notify canvas a node position changed |
| `node.setText(text)` | Update text content of a text card |

---

## Export / Import Cycle

```typescript
// CRDT → Canvas JSON (for importData)
function exportCanvasData(doc: LoroDoc): CanvasData {
  const nodes: CanvasNodeData[] = [];
  for (const [canvasId, nodeData] of doc.getMap("nodes").entries()) {
    nodes.push({
      ...nodeData,
      text: doc.getText(canvasId).toString() || nodeData.text,
    });
  }
  const edges = [...doc.getMap("edges").values()];
  return { nodes, edges };
}

// Canvas JSON → CRDT (diff-only writes to minimize CRDT churn)
function applyFromView(doc: LoroDoc, data: CanvasData): void {
  const nodesMap = doc.getMap("nodes");
  const edgesMap = doc.getMap("edges");
  const seen = new Set<string>();

  doc.transact(() => {
    for (const node of data.nodes) {
      seen.add(node.id);
      const { text, ...metadata } = node;
      if (!areEqual(nodesMap.get(node.id), metadata)) {
        nodesMap.set(node.id, metadata);
      }
      if (node.type === "text") {
        // Only update LoroText if content actually changed (avoid CRDT noise)
        const loroText = doc.getText(node.id);
        if (loroText.toString() !== text) {
          loroText.delete(0, loroText.length);
          loroText.insert(0, text ?? "");
        }
      }
    }
    // Remove deleted nodes
    for (const id of nodesMap.keys()) {
      if (!seen.has(id)) nodesMap.delete(id);
    }
    // Edges follow same pattern...
  });
}
```

---

## Canvas in IDocStorage

A `.canvas` file is stored as a single LoroDoc in `IDocStorage`, keyed by its vault path
(same as markdown notes). No subdocs. The `IDocStorage.loadSubdocs()` API is NOT used for
canvas files — it remains reserved for future embedded-note collaborative scenarios.

When the reconciler encounters a `.canvas` file:
1. `IDocStorage.load(canvasPath)` → get the LoroDoc bytes
2. Import into a `LoroDoc` instance
3. Attach the `CanvasPlugin` (hooks) to the active canvas view
4. On CRDT changes: export → `canvas.importData()`
5. On canvas saves: `getData()` → apply to CRDT → `IDocStorage.save()`

---

## Future Considerations

### If Obsidian Canvas adds explicit `parentId` to nodes
Migration: add a `parentId` field to the `LoroMap("nodes")` entry values.
No LoroTree migration needed.

### If nested group collaboration becomes a priority
Revisit LoroTree at that point, once:
1. The vault LoroTree is stable and well-understood
2. The Canvas spec has explicit parent-child in the JSON
3. The complexity cost is justified by actual usage

### Canvas cards embedding markdown notes
An embedded `.md` file card in Canvas references a separate note LoroDoc.
The Canvas doc stores only the file path reference (in `LoroMap("nodes")`).
The note doc is synced independently through the normal note sync path.
No new architecture needed — this falls out naturally from the layered model.
