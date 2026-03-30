# Manual Testing Suite - P2P Sync & Collision Safety

This document outlines the manual verification steps for the LoroTree-based synchronization and collision resolution logic.

## 1. Concurrent Name Collision (Hard Collision)
**Goal**: Verify that two peers creating the same filename while offline will both keep their data when they reconnect.

**Steps**:
1.  Prepare two Obsidian instances (Peer A and Peer B).
2.  Disconnect both from the network (or disable sync).
3.  **Peer A**: Create a file `Conflict.md` with content "Hello from A".
4.  **Peer B**: Create a file `Conflict.md` with content "Hello from B".
5.  Wait 5 seconds for local commits to stabilize.
6.  Enable sync on both.
7.  **Verify**:
    -   Both peers should now have two files: `Conflict.md` and `Conflict (Conflict 1).md`.
    -   Verify that no data was lost (one file contains "A", the other contains "B").

## 2. Asset Synchronization (WebRTC Priority)
**Goal**: Verify that assets (images/binaries) are transferred via WebRTC when peers are online, avoiding S3 until necessary.

**Steps**:
1.  Connect Peer A and Peer B via LAN or Mqtt.
2.  Open logs on Peer B (`Ctrl+Shift+I`).
3.  **Peer A**: Drag an image `test.png` into a note.
4.  **Peer B**:
    -   Check logs for `[FileTransfer] Requested test.png from Peer A`.
    -   Check logs for `[FileTransfer] Received file: test.png`.
    -   **Verify**: The image appears in Peer B's vault and is viewable.
    -   **Check S3 Logs**: Ensure no `NoSuchKey` errors occurred (S3 should not have been reached yet).

## 3. S3 Fallback (Grace Period)
**Goal**: Verify that S3 is used as a backup only after the 10-second WebRTC grace period.

**Steps**:
1.  Connect Peer A and Peer B.
2.  **Peer A**: Add an image `backup.png`.
3.  **Peer A**: Immediately shut down Obsidian (or disconnect).
4.  **Peer B**:
    -   Wait 10 seconds.
    -   Check logs for `[FileTransfer] WebRTC failed or timed out for backup.png. Falling back to S3.`.
    -   **Verify**: The file eventually downloads from S3 (if Peer A uploaded it before shutting down).

## 4. Deep Hierarchy Sync
**Goal**: Verify that moving whole folders works correctly across the tree.

**Steps**:
1.  Create a folder `Parent/Child`.
2.  Add `Note.md` inside `Child`.
3.  **Peer A**: Rename `Parent` to `Grandparent`.
4.  **Peer B**: Verify that the file path updates to `Grandparent/Child/Note.md` without duplication.

## 5. CAS Resilience (Rename/Move Binary)
**Goal**: Verify that renaming a binary file doesn't require a re-download.

**Steps**:
1.  **Peer A**: Add `photo.jpg`.
2.  **Peer B**: Wait for sync to complete (image appears).
3.  **Peer A**: Rename `photo.jpg` to `vacation.jpg`.
4.  **Peer B**:
    -   Check logs.
    -   **Verify**: The file is renamed instantly on disk.
    -   **Verify**: NO "Requested vacation.jpg from Peer A" log appears (because the hash was already known).

## 6. Shared Content (Duplicate Binary)
**Goal**: Verify that multiple tree nodes can share the same binary content hash.

**Steps**:
1.  **Peer A**: Copy `photo.jpg` to `copy-of-photo.jpg` inside Obsidian.
2.  **Peer B**: 
    -   **Verify**: Both files appear.
    -   **Verify**: Only one set of bytes was transferred (check logs for single download).
