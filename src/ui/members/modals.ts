import { App, ButtonComponent, Modal, Notice, Setting } from 'obsidian';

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
