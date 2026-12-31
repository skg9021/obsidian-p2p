import { Html5Qrcode } from 'html5-qrcode';
import { App, Modal, Notice, Setting } from 'obsidian';
import * as QRCode from 'qrcode';
import type { MemberRole } from '../core/members/log';
import { decodeQrPayload, encodeQrPayload, type InviteQrPayload, type QrPayload, type RelinkQrPayload } from '../core/members/service';
import { logger } from '../utils/logger';

export { decodeQrPayload, encodeQrPayload, type InviteQrPayload, type QrPayload, type RelinkQrPayload };

export const LINK_QR_WARNING =
  'Anyone with this code can read encrypted objects and object names, but not their contents.';

export interface ScannedQrHandlers {
  onInvite: (payload: InviteQrPayload, raw: string) => Promise<void> | void;
  onRelink: (payload: RelinkQrPayload, raw: string) => Promise<void> | void;
}
export interface ShowInviteQrOptions { payload: InviteQrPayload | string; displayName?: string; role?: MemberRole; expiresAt?: number; }
export type RelinkQrSource = RelinkQrPayload | string | (() => RelinkQrPayload | string);

function resolveTypedQr<T extends QrPayload['type']>(
  input: QrPayload | string,
  expectedType: T,
): { encoded: string; decoded: Extract<QrPayload, { type: T }> } {
  const encoded = typeof input === 'string' ? input.trim() : encodeQrPayload(input);
  const decoded = decodeQrPayload(encoded);
  if (decoded.type !== expectedType) throw new Error(`Expected a "${expectedType}" QR code, got "${decoded.type}".`);
  return { encoded, decoded: decoded as Extract<QrPayload, { type: T }> };
}

/** Validates a v1 QR payload (raw base64url string or object) and dispatches on `type`. */
export async function dispatchScannedQr(payload: string | QrPayload, handlers: ScannedQrHandlers): Promise<QrPayload> {
  const encoded = typeof payload === 'string' ? payload.trim() : encodeQrPayload(payload);
  const decoded = decodeQrPayload(encoded);
  if (decoded.type === 'invite') await handlers.onInvite(decoded, encoded);
  else await handlers.onRelink(decoded, encoded);
  return decoded;
}

async function renderQrModal(
  contentEl: HTMLElement,
  opts: { title: string; subtitle?: string; encoded?: string; error?: string; alt?: string; copyLabel?: string; copyNotice?: string },
): Promise<void> {
  contentEl.empty();
  contentEl.createEl('h2', { text: opts.title, cls: 'p2p-modal-title' });
  const warn = contentEl.createEl('p', { text: LINK_QR_WARNING, cls: 'p2p-modal-warning mod-warning' });
  Object.assign(warn.style, { fontWeight: '600', color: 'var(--text-warning, var(--text-error))' });
  if (opts.error || !opts.encoded) { contentEl.createEl('p', { text: opts.error ?? 'QR code is unavailable.', cls: 'p2p-modal-desc' }); return; }
  if (opts.subtitle) contentEl.createEl('p', { text: opts.subtitle, cls: 'p2p-modal-desc' });
  const img = contentEl.createDiv({ cls: 'p2p-qr-wrap' }).createEl('img');
  img.alt = opts.alt ?? 'Vault QR code';
  try { img.src = await QRCode.toDataURL(opts.encoded, { width: 300, margin: 2 }); }
  catch (err) {
    logger.error('Failed to render QR code', { error: err instanceof Error ? err.message : String(err) });
    contentEl.createEl('p', { text: 'Failed to generate QR code.' });
  }
  const encoded = opts.encoded;
  new Setting(contentEl).setName(opts.copyLabel ?? 'Copy code').setDesc('Use this if camera scanning is unavailable.')
    .addButton((btn) => btn.setButtonText('Copy').onClick(async () => { await navigator.clipboard.writeText(encoded); new Notice(opts.copyNotice ?? 'Code copied to clipboard.'); }));
}

export class ShowInviteQrModal extends Modal {
  constructor(app: App, private readonly input: ShowInviteQrOptions | InviteQrPayload | string) { super(app); }
  async onOpen(): Promise<void> {
    const opts: ShowInviteQrOptions = typeof this.input === 'string' || ('v' in this.input && 'type' in this.input) ? { payload: this.input } : this.input;
    const title = opts.displayName ? `Invite ${opts.displayName}` : 'Invite code';
    try {
      const { encoded, decoded } = resolveTypedQr(opts.payload, 'invite');
      await renderQrModal(this.contentEl, {
        title, encoded, alt: 'Vault invite QR code', copyLabel: 'Copy invite code', copyNotice: 'Invite code copied to clipboard.',
        subtitle: `Single-use invite${opts.role ? ` (${opts.role})` : ''}. Expires ${new Date(opts.expiresAt ?? decoded.expiresAt).toLocaleString()}.`,
      });
    } catch (err) { await renderQrModal(this.contentEl, { title, error: err instanceof Error ? err.message : String(err) }); }
  }
  onClose(): void { this.contentEl.empty(); }
}

export class ShowRelinkQrModal extends Modal {
  constructor(app: App, private readonly source: RelinkQrSource) { super(app); }
  async onOpen(): Promise<void> {
    try {
      const { encoded } = resolveTypedQr(typeof this.source === 'function' ? this.source() : this.source, 'relink');
      await renderQrModal(this.contentEl, {
        title: 'Re-link code', encoded, alt: 'Vault re-link QR code', copyLabel: 'Copy re-link code', copyNotice: 'Re-link code copied to clipboard.',
        subtitle: 'Scan on an existing member device to update bucket settings and credentials.',
      });
    } catch (err) { await renderQrModal(this.contentEl, { title: 'Re-link code', error: err instanceof Error ? err.message : String(err) }); }
  }
  onClose(): void { this.contentEl.empty(); }
}

export class ScanLinkQrModal extends Modal {
  private html5Qrcode: Html5Qrcode | null = null;
  private readonly scannerId = 'p2p-link-qr-reader';
  private handled = false;
  private scannerEl: HTMLDivElement | null = null;
  private statusEl: HTMLParagraphElement | null = null;

  constructor(
    app: App,
    private readonly handlers: ScannedQrHandlers,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl('h2', { text: 'Scan or paste link code', cls: 'p2p-modal-title' });
    contentEl.createEl('p', {
      text: 'Scan the QR code from your other device, take a photo of it, or paste the link code below.',
      cls: 'p2p-modal-desc',
    });

    this.scannerEl = contentEl.createEl('div', {
      attr: { id: this.scannerId },
      cls: 'p2p-scanner-wrap',
    });

    this.statusEl = contentEl.createEl('p', {
      text: 'Starting live camera...',
      cls: 'p2p-modal-desc',
    });

    const createHiddenImageInput = (capture?: string): HTMLInputElement => {
      const input = contentEl.createEl('input', {
        type: 'file',
        attr: {
          accept: 'image/*',
          ...(capture ? { capture } : {}),
        },
      });
      input.style.display = 'none';
      input.addEventListener('change', () => {
        const file = input.files?.[0];
        input.value = '';
        if (file) {
          void this.scanImageFile(file);
        }
      });
      return input;
    };

    const cameraCaptureInput = createHiddenImageInput('environment');
    const galleryInput = createHiddenImageInput();

    new Setting(contentEl)
      .setName('Scan QR from camera or photo')
      .setDesc('Opens your device camera or photo picker (recommended on mobile).')
      .addButton((btn) =>
        btn
          .setButtonText('Take photo')
          .setCta()
          .onClick(() => {
            cameraCaptureInput.click();
          }),
      )
      .addButton((btn) =>
        btn.setButtonText('Choose image').onClick(() => {
          galleryInput.click();
        }),
      );

    let manualCode = '';
    new Setting(contentEl)
      .setName('Link code')
      .setDesc('Paste the base64url link code if camera scanning is unavailable.')
      .addText((text) =>
        text.setPlaceholder('Paste link code...').onChange((val) => {
          manualCode = val;
        }),
      )
      .addButton((btn) =>
        btn.setButtonText('Apply').onClick(() => {
          void this.handlePayloadString(manualCode);
        }),
      );

    void this.startCameraScanner();
  }

  private async startCameraScanner(): Promise<void> {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      this.showCameraUnavailable(
        'Live camera preview is not available in this app. Use "Take photo", "Choose image", or paste the link code below.',
      );
      return;
    }

    try {
      this.html5Qrcode = new Html5Qrcode(this.scannerId);
      await this.html5Qrcode.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 240, height: 240 } },
        (decodedText) => {
          void this.handlePayloadString(decodedText);
        },
        () => undefined,
      );
      if (this.statusEl) {
        this.statusEl.style.display = 'none';
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.debug('Live camera QR scanner unavailable', { error: reason });
      await this.stopCameraScanner();
      this.showCameraUnavailable(
        `Live camera preview is unavailable (${reason}). Use "Take photo", "Choose image", or paste the link code below.`,
      );
    }
  }

  private showCameraUnavailable(message: string): void {
    if (this.scannerEl) {
      this.scannerEl.style.display = 'none';
    }
    if (this.statusEl) {
      this.statusEl.style.display = '';
      this.statusEl.setText(message);
    }
  }

  private async scanImageFile(file: File): Promise<void> {
    await this.stopCameraScanner();
    const scanner = new Html5Qrcode(this.scannerId);
    try {
      const decodedText = await scanner.scanFile(file, false);
      await this.handlePayloadString(decodedText);
    } catch (err) {
      logger.warn('Failed to decode QR code from image', {
        error: err instanceof Error ? err.message : String(err),
      });
      new Notice('No QR code found in that image. Try a clearer photo or paste the link code.');
    } finally {
      try {
        scanner.clear();
      } catch {
        // ignore cleanup failures
      }
    }
  }

  private async stopCameraScanner(): Promise<void> {
    if (!this.html5Qrcode) {
      return;
    }
    const scanner = this.html5Qrcode;
    this.html5Qrcode = null;
    try {
      if (scanner.isScanning) {
        await scanner.stop();
      }
      scanner.clear();
    } catch {
      // ignore cleanup failures
    }
  }

  private async handlePayloadString(raw: string): Promise<void> {
    if (this.handled) return;
    try {
      decodeQrPayload(raw);
    } catch (err) {
      new Notice(err instanceof Error ? err.message : String(err));
      return;
    }
    this.handled = true;
    await this.stopCameraScanner();
    this.close();
    try {
      await dispatchScannedQr(raw, this.handlers);
    } catch (err) {
      new Notice(err instanceof Error ? err.message : String(err));
    }
  }

  onClose(): void {
    void this.stopCameraScanner();
    this.contentEl.empty();
  }
}
