import type { Change, ContainerID, Frontiers, JsonDiff, LoroDoc } from 'loro-crdt';
import { NoteStore } from '../model/note-store';
import { VaultModel } from '../model/vault-model';
import type { Logger } from '../ports';
import { type DevicePlatform, generateFallbackDeviceName } from './device-names';
import { HistoryCollator } from './history-collator';
import type { CollatedSession, HistoryItem } from './history-types';
import { formatDeviceShortName } from './history-utils';

export interface ResolvedDeviceProfile {
  name: string;
  platform?: DevicePlatform;
}

export interface HistoryServiceOptions {
  noteStore: NoteStore;
  vault: VaultModel;
  logger: Logger;
  /**
   * Optional override for resolving a Loro peer ID to a cosmetic display profile.
   * Defaults to reading `vault.getDeviceProfile(peerId)`.
   */
  resolveDeviceProfile?: (peerId: string) => ResolvedDeviceProfile | undefined;
  /**
   * Optional mapping from a Loro peer ID string to a device ID.
   * When provided and no device profile is registered, peer names are formatted
   * using the device ID short form; otherwise a deterministic Nature fallback name is used.
   */
  resolveDeviceId?: (peerId: string) => string | undefined;
}

const DEFAULT_REVERT_MESSAGE = 'Reverted to earlier version';

/**
 * Manages CRDT history traversal, collation, diffing, point-in-time text
 * inspection, and non-destructive frontier revert on top of `VaultModel` and
 * `NoteStore`.
 */
export class HistoryService {
  private readonly noteStore: NoteStore;
  private readonly vault: VaultModel;
  private readonly logger: Logger;
  private readonly resolveDeviceProfile?: (peerId: string) => ResolvedDeviceProfile | undefined;
  private readonly resolveDeviceId?: (peerId: string) => string | undefined;

  constructor(opts: HistoryServiceOptions) {
    this.noteStore = opts.noteStore;
    this.vault = opts.vault;
    this.logger = opts.logger;
    this.resolveDeviceProfile = opts.resolveDeviceProfile;
    this.resolveDeviceId = opts.resolveDeviceId;
  }

  /**
   * Resolves a Loro peer ID into its cosmetic display name and optional platform.
   */
  resolvePeerDisplay(peerId: string): ResolvedDeviceProfile {
    const profile =
      this.resolveDeviceProfile?.(peerId) ?? this.vault.getDeviceProfile(peerId);
    if (profile && profile.name.trim().length > 0) {
      return {
        name: profile.name.trim(),
        ...(profile.platform ? { platform: profile.platform } : {}),
      };
    }

    if (this.resolveDeviceId) {
      const deviceId = this.resolveDeviceId(peerId);
      if (deviceId && deviceId.trim().length > 0) {
        return { name: formatDeviceShortName(deviceId) };
      }
      return { name: formatDeviceShortName(peerId) };
    }

    return { name: generateFallbackDeviceName(peerId) };
  }

  /**
   * Formats a Loro peer ID into a human-readable device name.
   */
  formatPeerName(peerId: string): string {
    return this.resolvePeerDisplay(peerId).name;
  }

  /**
   * Extracts the full edit history from a Loro document (defaults to the vault doc).
   * Preserves Loro commit messages such as `"external edit"`.
   */
  getHistory(doc: LoroDoc = this.vault.doc): HistoryItem[] {
    const history: HistoryItem[] = [];
    const frontiers = doc.frontiers();
    if (frontiers.length === 0) {
      return history;
    }

    try {
      doc.travelChangeAncestors(frontiers, (change: Change) => {
        const peerId = change.peer.toString();
        const peerDisplay = this.resolvePeerDisplay(peerId);
        const peerName = peerDisplay.name;
        this.logger.debug('Resolved history peer', {
          peerId,
          peerName,
          peerPlatform: peerDisplay.platform,
        });

        // Loro timestamps are in seconds (0 when recordTimestamp is disabled).
        const timestamp = change.timestamp ? Number(change.timestamp) * 1000 : 0;
        const defaultMessage =
          doc === this.vault.doc ? 'Synchronized vault updates' : 'Edited note content';
        const message =
          change.message && change.message.length > 0 ? change.message : defaultMessage;

        const endCounter = change.counter + Math.max(0, change.length - 1);

        history.push({
          peerId,
          peerName,
          ...(peerDisplay.platform ? { peerPlatform: peerDisplay.platform } : {}),
          timestamp,
          lamport: change.lamport,
          message,
          frontiers: [{ peer: change.peer, counter: endCounter }],
          deps: change.deps,
        });
        return true;
      });
    } catch (e) {
      this.logger.error('Failed to traverse history', {
        error: e instanceof Error ? e.message : String(e),
      });
    }

    return history.sort((a, b) => b.timestamp - a.timestamp || b.lamport - a.lamport);
  }

  /**
   * Extracts edit history for a specific note by `docId`.
   */
  async getNoteHistory(docId: string): Promise<HistoryItem[]> {
    if (!(await this.noteStore.has(docId))) {
      return [];
    }
    const doc = await this.noteStore.get(docId);
    return this.getHistory(doc);
  }

  /**
   * Returns edit history grouped into sessions for a Loro document (defaults to the vault doc).
   */
  getCollatedHistory(doc: LoroDoc = this.vault.doc): CollatedSession[] {
    return HistoryCollator.collate(this.getHistory(doc));
  }

  /**
   * Returns edit history grouped into sessions for a specific note by `docId`.
   */
  async getCollatedNoteHistory(docId: string): Promise<CollatedSession[]> {
    const rawHistory = await this.getNoteHistory(docId);
    return HistoryCollator.collate(rawHistory);
  }

  /**
   * Computes a semantic JSON diff between two frontiers on a Loro document.
   */
  getDiff(
    fromFrontiers: Frontiers,
    toFrontiers: Frontiers,
    doc: LoroDoc = this.vault.doc,
  ): [ContainerID, JsonDiff][] {
    try {
      return doc.diff(fromFrontiers, toFrontiers, true);
    } catch (e) {
      this.logger.error('Failed to compute diff', {
        error: e instanceof Error ? e.message : String(e),
      });
      return [];
    }
  }

  /**
   * Computes a semantic JSON diff between two frontiers for a specific note.
   */
  async getNoteDiff(
    docId: string,
    fromFrontiers: Frontiers,
    toFrontiers: Frontiers,
  ): Promise<[ContainerID, JsonDiff][]> {
    if (!(await this.noteStore.has(docId))) {
      return [];
    }
    const doc = await this.noteStore.get(docId);
    return this.getDiff(fromFrontiers, toFrontiers, doc);
  }

  /**
   * Retrieves the text content of a note `LoroDoc` at a given frontier without
   * mutating the document.
   */
  getTextAt(doc: LoroDoc, frontier: Frontiers): string {
    if (!frontier || frontier.length === 0) {
      this.logger.warn('Cannot get text at empty frontier');
      return '';
    }
    try {
      const fork = doc.forkAt(frontier);
      return fork.getText('text').toString();
    } catch (e) {
      this.logger.error('Failed to get text at frontier', {
        error: e instanceof Error ? e.message : String(e),
      });
      return '';
    }
  }

  /**
   * Retrieves the text content of a note `docId` at a given frontier.
   */
  async textAt(docId: string, frontier: Frontiers): Promise<string> {
    if (!frontier || frontier.length === 0) {
      this.logger.warn('Cannot get text at empty frontier', { docId });
      return '';
    }
    if (!(await this.noteStore.has(docId))) {
      this.logger.warn('Cannot get text for unknown note', { docId });
      return '';
    }
    const doc = await this.noteStore.get(docId);
    return this.getTextAt(doc, frontier);
  }

  /**
   * Reverts a note to its text at `frontier` by applying `text.update(textAt(frontier))`
   * as a new commit, preserving full CRDT history.
   */
  async revert(
    docId: string,
    frontier: Frontiers,
    message: string = DEFAULT_REVERT_MESSAGE,
  ): Promise<string> {
    if (!frontier || frontier.length === 0) {
      throw new Error('Cannot revert to an empty frontier');
    }
    if (!(await this.noteStore.has(docId))) {
      throw new Error(`Note not found: ${docId}`);
    }

    const doc = await this.noteStore.get(docId);
    const fork = doc.forkAt(frontier);
    const targetText = fork.getText('text').toString();

    const text = doc.getText('text');
    if (text.toString() !== targetText) {
      text.update(targetText);
      if (message.length > 0) {
        doc.setNextCommitMessage(message);
      }
      doc.commit();
      this.logger.info('Reverted note to frontier', { docId });
    }

    return targetText;
  }
}
