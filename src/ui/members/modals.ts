import { App, ButtonComponent, Modal, Notice, Setting, type TextComponent } from 'obsidian';
import { type BucketCredential, parseRecoveryCode } from '../../core/members/crypto';
import type { MemberRole } from '../../core/members/log';
import { type BucketAddress, type CreateInviteOptions, type CreateInviteResult, decodeQrPayload, type RelinkQrPayload } from '../../core/members/service';
import { ScanLinkQrModal, ShowInviteQrModal } from '../link-modals';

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

export type RemoveModalTargetKind = 'person' | 'device';
export interface RemoveModalOptions {
  targetKind: RemoveModalTargetKind;
  targetName: string;
  deviceName?: string;
  remainingDeviceCount: number;
  isLastOwner?: boolean;
  hasRecoveryKey?: boolean;
  onConfirm: () => Promise<number | void> | number | void;
}
export interface RecoveryModalInput {
  recoveryCode: string; displayName: string; relinkQr?: string;
  s3Endpoint?: string; s3Region?: string; s3BucketName?: string;
  accessKeyId?: string; secretAccessKey?: string; vaultId?: string; genesisHash?: string;
}
export interface RecoverOwnerInput {
  code: string; displayName: string; address: BucketAddress; credential: BucketCredential; vaultId: string; genesisHash: string;
}
export type ValidateRecoveryModalResult = { ok: true; value: RecoverOwnerInput } | { ok: false; error: string };
export interface RecoverOwnerModalOptions {
  initial?: Partial<RecoveryModalInput>;
  onRecover: (input: RecoverOwnerInput) => Promise<void> | void;
}

const GENESIS_HASH_RE = /^[0-9a-f]{64}$/;
type BucketFieldKey = 's3Endpoint' | 's3Region' | 's3BucketName' | 'accessKeyId' | 'secretAccessKey' | 'vaultId' | 'genesisHash';
const RECOVERY_BUCKET_FIELDS: ReadonlyArray<[BucketFieldKey, string, string, boolean?]> = [
  ['s3Endpoint', 'S3 endpoint', 'https://s3.us-west-004.backblazeb2.com'],
  ['s3Region', 'Region', 'us-west-004'],
  ['s3BucketName', 'Bucket name', 'my-obsidian-vault'],
  ['accessKeyId', 'Access key ID', 'Access key ID'],
  ['secretAccessKey', 'Secret access key', 'Secret access key', true],
  ['vaultId', 'Vault ID', 'Vault ID from vault.json'],
  ['genesisHash', 'Genesis hash', '64-character SHA-256 hex from vault.json'],
];

/** Formats the post-removal notice shown after rotating the vault key (Item 26). */
export function formatRemovalSuccessMessage(name: string, remainingDeviceCount: number): string {
  const label = name.trim() || 'Member';
  const count = Number.isFinite(remainingDeviceCount) ? Math.max(0, Math.floor(remainingDeviceCount)) : 0;
  return `${label} was removed. The vault key was rotated for the remaining ${count} ${count === 1 ? 'device' : 'devices'}.`;
}

/** Confirms removing a person or single device, blocks last-owner removal without a recovery key, and notifies on completion. */
export class RemoveModal extends Modal {
  private submitting = false;
  constructor(app: App, private readonly opts: RemoveModalOptions) { super(app); }

  onOpen(): void {
    const { contentEl } = this;
    const personName = this.opts.targetName.trim() || 'this member';
    const deviceName = this.opts.deviceName?.trim() ?? '';
    const isDevice = this.opts.targetKind === 'device';
    const removedLabel = isDevice ? (deviceName || personName) : personName;
    const remaining = Number.isFinite(this.opts.remainingDeviceCount) ? Math.max(0, Math.floor(this.opts.remainingDeviceCount)) : 0;
    const blocked = Boolean(this.opts.isLastOwner) && !this.opts.hasRecoveryKey;

    contentEl.empty();
    contentEl.createEl('h2', { text: blocked ? `Cannot remove ${removedLabel}` : `Remove ${removedLabel}`, cls: 'p2p-modal-title' });
    if (blocked) {
      const warn = contentEl.createEl('p', {
        text: 'Cannot remove the last owner device without a recovery key. Add another owner device first so this encrypted vault remains accessible.',
        cls: 'p2p-modal-warning mod-warning',
      });
      Object.assign(warn.style, { fontWeight: '600', color: 'var(--text-warning, var(--text-error))' });
    } else {
      const detail = isDevice
        ? (deviceName && this.opts.targetName.trim() && deviceName !== this.opts.targetName.trim()
          ? `Remove device "${deviceName}" (${personName}) from this vault? Other devices belonging to ${personName} will keep syncing.`
          : `Remove device "${removedLabel}" from this vault? Other devices belonging to this person will keep syncing.`)
        : `Remove ${personName} and all of their devices from this vault?`;
      contentEl.createEl('p', { text: detail, cls: 'p2p-modal-desc' });
      const rotationWarn = contentEl.createEl('p', {
        text: `The vault key will rotate for the remaining ${remaining} ${remaining === 1 ? 'device' : 'devices'}. Removed devices will not decrypt future changes, and their later edits will be held back.`,
        cls: 'p2p-modal-warning mod-warning',
      });
      rotationWarn.style.color = 'var(--text-warning, var(--text-error))';
      if (this.opts.isLastOwner && this.opts.hasRecoveryKey) {
        contentEl.createEl('p', { text: 'This removes the last active owner device. You will need your recovery key to recover owner access later.', cls: 'p2p-modal-desc' });
      }
    }

    let cancelBtn: ButtonComponent | null = null, removeBtn: ButtonComponent | null = null;
    new Setting(contentEl)
      .addButton((btn) => { cancelBtn = btn; btn.setButtonText(blocked ? 'Close' : 'Cancel').onClick(() => this.close()); })
      .addButton((btn) => {
        removeBtn = btn;
        btn.setButtonText('Remove').setWarning().setDisabled(blocked).onClick(async () => {
          if (blocked || this.submitting) return;
          this.submitting = true; cancelBtn?.setDisabled(true); removeBtn?.setDisabled(true);
          try {
            const updated = await this.opts.onConfirm();
            this.close();
            new Notice(formatRemovalSuccessMessage(removedLabel, typeof updated === 'number' ? updated : remaining));
          } catch (err) {
            this.submitting = false; cancelBtn?.setDisabled(false); removeBtn?.setDisabled(false);
            new Notice(`Failed to remove ${removedLabel}: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
      });
  }
  onClose(): void { this.contentEl.empty(); }
}

/** Validates recovery code, display name, and bucket details (from Re-link QR or manual inputs). */
export function validateRecoveryModalInput(input: RecoveryModalInput): ValidateRecoveryModalResult {
  const rawCode = (input.recoveryCode ?? '').trim();
  if (!rawCode) return { ok: false, error: 'Recovery code is required.' };
  if (!parseRecoveryCode(rawCode)) return { ok: false, error: 'Invalid recovery code. Enter all 14 groups of 4 characters and verify the checksum.' };
  const compact = rawCode.replace(/[-\s]+/g, '').toUpperCase();
  const groups: string[] = [];
  for (let i = 0; i < compact.length; i += GROUP_LEN) groups.push(compact.slice(i, i + GROUP_LEN));
  const displayName = (input.displayName ?? '').trim();
  if (!displayName) return { ok: false, error: 'Display name is required.' };

  const vals: Record<BucketFieldKey, string> = {
    s3Endpoint: (input.s3Endpoint ?? '').trim(), s3Region: (input.s3Region ?? '').trim(), s3BucketName: (input.s3BucketName ?? '').trim(),
    accessKeyId: (input.accessKeyId ?? '').trim(), secretAccessKey: (input.secretAccessKey ?? '').trim(),
    vaultId: (input.vaultId ?? '').trim(), genesisHash: (input.genesisHash ?? '').trim(),
  };
  const relinkRaw = (input.relinkQr ?? '').trim();
  if (relinkRaw) {
    let decoded: ReturnType<typeof decodeQrPayload>;
    try { decoded = decodeQrPayload(relinkRaw); }
    catch (err) { return { ok: false, error: err instanceof Error ? err.message : 'Invalid re-link QR code.' }; }
    if (decoded.type !== 'relink') return { ok: false, error: 'Expected a re-link QR code, not an invite code.' };
    for (const [k] of RECOVERY_BUCKET_FIELDS) vals[k] = vals[k] || decoded[k];
  }

  for (const [k, label] of RECOVERY_BUCKET_FIELDS) if (!vals[k]) return { ok: false, error: `${label} is required.` };
  const genesisHash = vals.genesisHash.toLowerCase();
  if (!GENESIS_HASH_RE.test(genesisHash)) return { ok: false, error: 'Genesis hash must be a 64-character SHA-256 hex string.' };
  return {
    ok: true,
    value: {
      code: groups.join('-'), displayName,
      address: { endpoint: vals.s3Endpoint, region: vals.s3Region, bucket: vals.s3BucketName },
      credential: { accessKeyId: vals.accessKeyId, secretAccessKey: vals.secretAccessKey },
      vaultId: vals.vaultId, genesisHash,
    },
  };
}

/** Collects the 14-group recovery code, display name, and Re-link QR or manual bucket details (§11, Item 26). */
export class RecoverOwnerModal extends Modal {
  private submitting = false;
  constructor(app: App, private readonly opts: RecoverOwnerModalOptions) { super(app); }

  onOpen(): void {
    const { contentEl } = this, init = this.opts.initial;
    const draft: RecoveryModalInput = {
      recoveryCode: init?.recoveryCode ?? '', displayName: init?.displayName ?? '',
      s3Endpoint: init?.s3Endpoint ?? '', s3Region: init?.s3Region ?? '', s3BucketName: init?.s3BucketName ?? '',
      accessKeyId: init?.accessKeyId ?? '', secretAccessKey: init?.secretAccessKey ?? '',
      vaultId: init?.vaultId ?? '', genesisHash: init?.genesisHash ?? '',
    };
    let relinkRaw = init?.relinkQr ?? '', unappliedRelinkQr = relinkRaw;
    const inputs: Partial<Record<BucketFieldKey, TextComponent>> = {};

    contentEl.empty();
    contentEl.createEl('h2', { text: 'Recover owner access', cls: 'p2p-modal-title' });
    contentEl.createEl('p', { text: 'Enter your 14-group recovery code and either apply a re-link QR code from an active member or enter bucket details manually.', cls: 'p2p-modal-desc' });
    const statusEl = contentEl.createEl('p', { cls: 'p2p-recovery-status' });
    Object.assign(statusEl.style, { fontSize: 'var(--font-ui-small)', color: 'var(--text-warning)' });

    const setStatus = (msg: string, isError: boolean): void => {
      statusEl.style.color = isError ? 'var(--text-warning, var(--text-error))' : 'var(--text-success, var(--text-muted))';
      statusEl.setText(msg);
    };
    const applyRelinkPayload = (payload: RelinkQrPayload): void => {
      for (const [k] of RECOVERY_BUCKET_FIELDS) { draft[k] = payload[k]; inputs[k]?.setValue(payload[k]); }
      unappliedRelinkQr = '';
      setStatus('Bucket details populated from re-link code.', false);
    };
    const applyRelinkRaw = (raw: string): void => {
      const trimmed = raw.trim();
      if (!trimmed) { const msg = 'Paste a re-link code first.'; setStatus(msg, true); new Notice(msg); return; }
      try {
        const decoded = decodeQrPayload(trimmed);
        if (decoded.type !== 'relink') throw new Error('Expected a re-link QR code, not an invite code.');
        applyRelinkPayload(decoded);
      } catch (err) { const msg = err instanceof Error ? err.message : String(err); setStatus(msg, true); new Notice(msg); }
    };

    new Setting(contentEl).setName('Recovery code').setDesc('14 groups of 4 characters (case-insensitive).')
      .addText((t) => t.setPlaceholder('XXXX-XXXX-XXXX-...').setValue(draft.recoveryCode).onChange((v) => { draft.recoveryCode = v; }));
    new Setting(contentEl).setName('Display name').setDesc('Your name shown in edit history for the recovered owner account.')
      .addText((t) => t.setPlaceholder('e.g. Alice').setValue(draft.displayName).onChange((v) => { draft.displayName = v; }));
    new Setting(contentEl).setName('Re-link code (optional)').setDesc('Paste or scan a re-link QR code from an active member to autofill bucket details.')
      .addText((t) => t.setPlaceholder('Paste re-link code...').setValue(relinkRaw).onChange((v) => { relinkRaw = v; unappliedRelinkQr = v; }))
      .addButton((btn) => btn.setButtonText('Apply code').onClick(() => applyRelinkRaw(relinkRaw)))
      .addButton((btn) => btn.setButtonText('Scan QR').onClick(() => {
        new ScanLinkQrModal(this.app, {
          onInvite: () => { const msg = 'Expected a re-link QR code, not an invite code.'; setStatus(msg, true); new Notice(msg); },
          onRelink: (payload) => applyRelinkPayload(payload),
        }).open();
      }));

    for (const [key, label, placeholder, isPassword] of RECOVERY_BUCKET_FIELDS) {
      new Setting(contentEl).setName(label).addText((t) => {
        inputs[key] = t;
        if (isPassword) t.inputEl.type = 'password';
        t.setPlaceholder(placeholder).setValue(draft[key] ?? '').onChange((v) => { draft[key] = v; });
      });
    }

    let cancelBtn: ButtonComponent | null = null, submitBtn: ButtonComponent | null = null;
    new Setting(contentEl)
      .addButton((btn) => { cancelBtn = btn; btn.setButtonText('Cancel').onClick(() => this.close()); })
      .addButton((btn) => {
        submitBtn = btn;
        btn.setButtonText('Recover owner access').setCta().onClick(async () => {
          if (this.submitting) return;
          const validated = validateRecoveryModalInput({ ...draft, ...(unappliedRelinkQr.trim() ? { relinkQr: unappliedRelinkQr } : {}) });
          if ('error' in validated) { setStatus(validated.error, true); new Notice(validated.error); return; }
          this.submitting = true; cancelBtn?.setDisabled(true); submitBtn?.setDisabled(true); setStatus('', false);
          try { await this.opts.onRecover(validated.value); this.close(); }
          catch (err) {
            this.submitting = false; cancelBtn?.setDisabled(false); submitBtn?.setDisabled(false);
            const msg = err instanceof Error ? err.message : String(err);
            setStatus(msg, true); new Notice(`Failed to recover owner access: ${msg}`);
          }
        });
      });
  }
  onClose(): void { this.contentEl.empty(); }
}
