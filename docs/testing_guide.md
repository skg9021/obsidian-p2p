# P2P Sync Engine: Manual Testing & Stress Test Guide

This document outlines the battery of manual tests required to verify the integrity of the refactored P2P Sync Engine (Milestones 4-5).

---

## ── Phase 1: Smoke Tests (Consistency) ──

### 1.1 Metadata-Only Sync
- **Setup**: Two peers connected.
- **Action**: Create a new `.md` note on Peer A.
- **Verify**: Note appears instantly on Peer B. Check the **Status Bar**; it shouldBriefly show `Synced`.
- **Expected**: Path and title match perfectly.

### 1.2 Binary Asset Sync (P2P)
- **Setup**: Two peers. Peer A has an image `hero.png`.
- **Action**: Insert `![[hero.png]]` into a note on Peer B.
- **Verify**: 
    1. **Dashboard**: "Active Transfers" shows `hero.png` at `x%`.
    2. **Status Bar**: Shows `↓ 1 Files`.
    3. **Disk**: Physical file appeared in the vault.
- **Expected**: P2P discovery (Asset Prober) triggers via Gossip and completes reassembly via ChunkEngine.

---

## ── Phase 2: Core Refactor Logic (Milestone 4 Special) ──

### 2.1 The "Path-at-Finish" Race Condition
- **Setup**: Large file download in progress on Peer B (e.g., 50MB video).
- **Action**: While it's 50% done, **Rename** the file on Peer A from `video.mp4` to `final_cut.mp4`.
- **Verify**: When reassembly finishes on Peer B, check where the file is written.
- **Expected**: The file should be written to `final_cut.mp4`. The `FileTransferService` must resolve the Loro Path **at the moment of reassembly completion**, not at the start.

### 2.2 Ephemeral Discovery (Gossip) Timeout
- **Setup**: Peer A has a file. Peer B requests it. Peer A goes offline immediately after probe.
- **Action**: Wait 15 seconds.
- **Verify**: Check console/logs.
- **Expected**: S3 Fallback should trigger (if enabled) OR a notification should appear. The `AssetProber` should clear the `discoveredProviders` after a timeout.

---

## ── Phase 3: Conflict & Edge Cases ──

### 3.1 Divergent Rename Conflict
- **Setup**: Two peers offline.
- **Action**: 
    1. Peer A renames `image.jpg` to `A_image.jpg`.
    2. Peer B renames `image.jpg` to `B_image.jpg`.
- **Action**: Bring both online.
- **Verify**: 
    1. Check if both files exist.
    2. Check **UI Dashboard -> Conflicts Pane**.
- **Expected**: Loro merges the tree. One file remains as renamed, the other becomes `... (Conflict).jpg`. The Dashboard must list the conflict.

### 3.2 Metadata vs. CAS Integrity
- **Setup**: Peer A has `drawing.png`.
- **Action**: Delete the file in Obsidian on Peer A.
- **Verify**: 
    1. Check `asset-registry` (internal dump).
    2. Peer B tries to request the SAME file (perhaps from a different path).
- **Expected**: The binary asset should still exist in the `asset-registry` even if the `vault-registry` link is deleted (CAS deduplication).

---

## ── Phase 4: Stress Tests (Load & Volume) ──

### 4.1 The "100-File Storm"
- **Action**: Run a script/command to copy 100 small images into the vault simultaneously.
- **Verify**: 
    1. **UI**: Check if the "Active Transfers" list handles 100 items without crashing or serious lag (due to Svelte virtualization/efficient updates).
    2. **Status Bar**: Should show `↓ 100 Files`.
    3. **Network**: CPU/Memory usage monitoring.
- **Expected**: Throttle/Queue logic in `FileTransferService` should limit active downloads to `MAX_CONCURRENT` (default 5).

### 4.2 Large Binary Reassembly
- **Action**: Sync a 250MB+ file.
- **Verify**: Memory usage of the `ChunkEngine`.
- **Expected**: Memory should remain stable. Chunks should be written to IndexedDB/Temp storage and only held in RAM during reassembly.

---

## ── Phase 5: UI Verification ──

- [ ] **Status Bar**: Does it show `0 Peers` correctly when switching to a room with no one?
- [ ] **Dashboard**: Do progress bars animate smoothly?
- [ ] **Peer Names**: Do names change from "Unknown" to "Human Name" once the Presence map syncs?
- [ ] **Resolve Button**: Does clicking a conflict entry open the file in the active leaf?

---

> [!TIP]
> **Pro Tip**: Use `P2P: Dump Sync State` command (Ctrl+Shift+I) frequently during these tests to verify that the `vault-registry` map matches your expectations.
