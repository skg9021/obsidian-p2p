import { App, ButtonComponent, Modal, Notice, Setting } from 'obsidian';
import type { MemberRole } from '../../core/members/log';
import type { CreateInviteOptions, CreateInviteResult } from '../../core/members/service';
import { ShowInviteQrModal } from '../link-modals';

export type RecoveryCodeOutcome = 'confirmed' | 'skipped' | 'cancelled';

const RECOVERY_GROUPS = 14;
const GROUP_LEN = 4;

/** Extracts group 14 (the 4-character checksum group) from a 14-group recovery code. */
export function extractRecoveryChecksumGroup(code: string): string {
  const groups = code.trim().toUpperCase().split(/[-\s]+/).filter(Boolean);
  if (groups.length !== RECOVERY_GROUPS || groups.some((g) => g.length !== GROUP_LEN)) {
    throw new Error('Recovery code must contain 14 groups of 4 characters.');
  }
  return groups[RECOVERY_GROUPS - 1];
}

/** Returns true when `input` matches group 14 of `code` (case-insensitive). */
export function isRecoveryGroup14Match(code: string, input: string): boolean {
  return input.replace(/[-\s]+/g, '').toUpperCase() === extractRecoveryChecksumGroup(code);
}

/** Shows the 14-group recovery code once; requires typing group 14 or explicit skip. */
export class RecoveryCodeModal extends Modal {
  private resolved = false;
  private readonly checksumGroup: string;

  constructor(app: App, private readonly code: string, private readonly onResult: (outcome: RecoveryCodeOutcome) => void) {
    super(app);
    this.checksumGroup = extractRecoveryChecksumGroup(code);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Save your recovery key', cls: 'p2p-modal-title' });
    contentEl.createEl('p', {
      text: 'Shown once. Because the bucket is encrypted, losing every member device without this code makes your vault unreadable.',
      cls: 'p2p-modal-desc',
    });
    const codeBox = contentEl.createEl('pre', { text: this.code, cls: 'p2p-recovery-code' });
    Object.assign(codeBox.style, {
      userSelect: 'all', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
      padding: '12px', borderRadius: '6px', background: 'var(--background-secondary)', fontFamily: 'var(--font-monospace)',
    });
    new Setting(contentEl).setName('Recovery code (14 groups)').setDesc('Group 14 is the final 4-character checksum group.')
      .addButton((btn) => btn.setButtonText('Copy').onClick(async () => {
        await navigator.clipboard.writeText(this.code);
        new Notice('Recovery code copied to clipboard.');
      }));

    let input = '';
    let confirmBtn: ButtonComponent | null = null;
    const statusEl = contentEl.createEl('p', { cls: 'p2p-recovery-confirm-status' });
    Object.assign(statusEl.style, { fontSize: 'var(--font-ui-small)', color: 'var(--text-warning)' });

    new Setting(contentEl).setName('Confirm group 14').setDesc('Type the last 4-character group (group 14) to confirm.')
      .addText((text) => {
        text.setPlaceholder('XXXX').onChange((value) => {
          input = value;
          const norm = input.replace(/[-\s]+/g, '').toUpperCase();
          const matched = norm === this.checksumGroup;
          confirmBtn?.setDisabled(!matched);
          statusEl.setText(norm.length >= GROUP_LEN && !matched ? 'Group 14 does not match.' : '');
        });
        text.inputEl.addEventListener('keydown', (evt: KeyboardEvent) => {
          if (evt.key === 'Enter' && isRecoveryGroup14Match(this.code, input)) this.finish('confirmed');
        });
      });

    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText('Skip (not recommended)').setWarning().onClick(() => this.finish('skipped')))
      .addButton((btn) => {
        confirmBtn = btn;
        btn.setButtonText('Confirm saved').setCta().setDisabled(true).onClick(() => {
          if (isRecoveryGroup14Match(this.code, input)) this.finish('confirmed');
        });
      });
  }

  private finish(outcome: RecoveryCodeOutcome): void {
    if (this.resolved) return;
    this.resolved = true;
    this.close();
    this.onResult(outcome);
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) { this.resolved = true; this.onResult('cancelled'); }
  }
}

export function openRecoveryCodeModal(app: App, code: string): Promise<RecoveryCodeOutcome> {
  return new Promise((resolve) => new RecoveryCodeModal(app, code, resolve).open());
}

export interface InvitePersonModalOptions { personId?: string; initialDisplayName?: string; initialRole?: MemberRole; onCreateInvite: (opts: CreateInviteOptions) => Promise<CreateInviteResult>; }
export type JoinWaitingStatus = 'pending' | 'expired';
export interface JoinWaitingModalOptions { fingerprint: string; expiresAt: number; status?: JoinWaitingStatus; now?: () => number; onCancel: () => Promise<void> | void; }
export interface ApprovalRequestInfo { displayName: string; role: MemberRole; deviceName: string; fingerprint: string; expiresAt?: number; }
export interface ApprovalModalOptions { request: ApprovalRequestInfo; onApprove: () => Promise<void> | void; onReject: () => Promise<void> | void; }

function renderFingerprintBox(contentEl: HTMLElement, fingerprint: string): void {
  const el = contentEl.createEl('pre', { text: fingerprint, cls: 'p2p-key-fingerprint' });
  Object.assign(el.style, { userSelect: 'all', padding: '10px', borderRadius: '6px', background: 'var(--background-secondary)', fontFamily: 'var(--font-monospace)' });
}

/** Creates an invite (new person or "Add device for…") and opens `ShowInviteQrModal`. */
export class InvitePersonModal extends Modal {
  private submitting = false;
  constructor(app: App, private readonly opts: InvitePersonModalOptions) { super(app); }
  onOpen(): void {
    const { contentEl } = this, isAddDevice = Boolean(this.opts.personId);
    let displayName = this.opts.initialDisplayName?.trim() ?? '', role: MemberRole = this.opts.initialRole ?? 'editor';
    contentEl.empty();
    contentEl.createEl('h2', { text: isAddDevice ? (displayName ? `Add device for ${displayName}` : 'Add device') : 'Invite person', cls: 'p2p-modal-title' });
    contentEl.createEl('p', { text: isAddDevice ? 'Create a single-use invite code to link another device for this person (valid for 24 hours).' : 'Create a single-use invite code valid for 24 hours.', cls: 'p2p-modal-desc' });
    new Setting(contentEl).setName('Display name').setDesc('Name shown in edit history.').addText((text) => {
      text.setPlaceholder('e.g. Bob').setValue(displayName).onChange((v) => { displayName = v; });
      if (isAddDevice && displayName) text.setDisabled(true);
    });
    new Setting(contentEl).setName('Role').setDesc('Owners can manage members, snapshots, and cleanup.').addDropdown((dd) => {
      dd.addOption('editor', 'Editor').addOption('owner', 'Owner').setValue(role).onChange((v) => { if (v === 'editor' || v === 'owner') role = v; });
      if (isAddDevice) dd.setDisabled(true);
    });
    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText('Cancel').onClick(() => this.close()))
      .addButton((btn) => btn.setButtonText('Create invite').setCta().onClick(async () => {
        if (this.submitting) return;
        const name = displayName.trim();
        if (!name) { new Notice('Display name is required.'); return; }
        this.submitting = true; btn.setDisabled(true);
        try {
          const res = await this.opts.onCreateInvite({ displayName: name, role, ...(this.opts.personId ? { personId: this.opts.personId } : {}) });
          this.close();
          new ShowInviteQrModal(this.app, { payload: res.qrPayload, displayName: name, role, expiresAt: res.expiresAt }).open();
        } catch (err) { this.submitting = false; btn.setDisabled(false); new Notice(`Failed to create invite: ${err instanceof Error ? err.message : String(err)}`); }
      }));
  }
  onClose(): void { this.contentEl.empty(); }
}

/** Displays key fingerprint (`XXXX-XXXX-XXXX`), pending/expired status, expiry time, and Cancel. */
export class JoinWaitingModal extends Modal {
  private statusOverride?: JoinWaitingStatus;
  private cancelling = false;
  constructor(app: App, private readonly opts: JoinWaitingModalOptions) { super(app); this.statusOverride = opts.status; }
  setStatus(status: JoinWaitingStatus): void { this.statusOverride = status; this.render(); }
  onOpen(): void { this.render(); }
  private render(): void {
    const { contentEl } = this, expired = this.statusOverride === 'expired' || (this.opts.now ?? Date.now)() >= this.opts.expiresAt;
    const expiryLabel = new Date(this.opts.expiresAt).toLocaleString();
    contentEl.empty();
    contentEl.createEl('h2', { text: expired ? 'Invite expired' : 'Waiting for approval', cls: 'p2p-modal-title' });
    contentEl.createEl('p', { text: expired ? 'Invite expired — ask an owner for a new code.' : `Waiting for an owner to approve. Your key fingerprint: ${this.opts.fingerprint}`, cls: 'p2p-modal-desc' });
    renderFingerprintBox(contentEl, this.opts.fingerprint);
    contentEl.createEl('p', { text: expired ? `Expired at ${expiryLabel}.` : `Expires at ${expiryLabel}. Local edits will upload once approved.`, cls: 'p2p-modal-desc' });
    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText('Close').onClick(() => this.close()))
      .addButton((btn) => btn.setButtonText('Cancel').setWarning().onClick(async () => {
        if (this.cancelling) return;
        this.cancelling = true; btn.setDisabled(true);
        try { await this.opts.onCancel(); this.close(); }
        catch (err) { this.cancelling = false; btn.setDisabled(false); new Notice(`Failed to cancel join: ${err instanceof Error ? err.message : String(err)}`); }
      }));
  }
  onClose(): void { this.contentEl.empty(); }
}

/** Shows pending join request details & fingerprint with Approve / Reject buttons. */
export class ApprovalModal extends Modal {
  private busy = false;
  constructor(app: App, private readonly opts: ApprovalModalOptions) { super(app); }
  onOpen(): void {
    const { contentEl } = this, { displayName, role, deviceName, fingerprint } = this.opts.request;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Approve join request', cls: 'p2p-modal-title' });
    contentEl.createEl('p', { text: `${deviceName} (${displayName}) wants to join as ${role}. Fingerprint ${fingerprint}. Compare it with the screen of the new device.`, cls: 'p2p-modal-desc' });
    renderFingerprintBox(contentEl, fingerprint);
    let approveBtn: ButtonComponent | null = null, rejectBtn: ButtonComponent | null = null;
    const run = async (action: () => Promise<void> | void, label: string): Promise<void> => {
      if (this.busy) return;
      this.busy = true; approveBtn?.setDisabled(true); rejectBtn?.setDisabled(true);
      try { await action(); this.close(); }
      catch (err) { this.busy = false; approveBtn?.setDisabled(false); rejectBtn?.setDisabled(false); new Notice(`Failed to ${label}: ${err instanceof Error ? err.message : String(err)}`); }
    };
    new Setting(contentEl)
      .addButton((btn) => { rejectBtn = btn; btn.setButtonText('Reject').setWarning().onClick(() => void run(this.opts.onReject, 'reject request')); })
      .addButton((btn) => { approveBtn = btn; btn.setButtonText('Approve').setCta().onClick(() => void run(this.opts.onApprove, 'approve request')); });
  }
  onClose(): void { this.contentEl.empty(); }
}
