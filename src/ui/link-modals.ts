import { decode, encode } from '@msgpack/msgpack';
import { Html5Qrcode } from 'html5-qrcode';
import { App, Modal, Notice, Setting } from 'obsidian';
import * as QRCode from 'qrcode';
import type P2PSyncPlugin from '../main';
import { logger } from '../utils/logger';

export const LINK_QR_WARNING =
  'Anyone who sees this code can read and change your vault.';

export interface LinkQrPayload {
  v: 1;
  vaultId: string;
  s3Endpoint: string;
  s3Region: string;
  s3BucketName: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array {
  const cleaned = input.trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
  const binary = atob(cleaned + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodeLinkPayload(payload: LinkQrPayload): string {
  return bytesToBase64Url(encode(payload));
}

export function decodeLinkPayload(raw: string): LinkQrPayload {
  let decoded: unknown;
  try {
    decoded = decode(base64UrlToBytes(raw));
  } catch {
    throw new Error('Invalid link code: could not decode payload.');
  }

  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('Invalid link code: expected an object payload.');
  }

  const obj = decoded as Record<string, unknown>;
  if (obj.v !== 1) {
    throw new Error(`Unsupported link code version: ${String(obj.v)}`);
  }

  const requiredFields = [
    'vaultId',
    's3Endpoint',
    's3Region',
    's3BucketName',
    's3AccessKeyId',
    's3SecretAccessKey',
  ] as const;

  for (const field of requiredFields) {
    const val = obj[field];
    if (typeof val !== 'string' || val.trim().length === 0) {
      throw new Error(`Invalid link code: missing required field "${field}".`);
    }
  }

  return {
    v: 1,
    vaultId: (obj.vaultId as string).trim(),
    s3Endpoint: (obj.s3Endpoint as string).trim(),
    s3Region: (obj.s3Region as string).trim(),
    s3BucketName: (obj.s3BucketName as string).trim(),
    s3AccessKeyId: (obj.s3AccessKeyId as string).trim(),
    s3SecretAccessKey: (obj.s3SecretAccessKey as string).trim(),
  };
}

export class ShowLinkQrModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: P2PSyncPlugin,
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl('h2', { text: 'Link another device', cls: 'p2p-modal-title' });

    const warningEl = contentEl.createEl('p', {
      text: LINK_QR_WARNING,
      cls: 'p2p-modal-warning mod-warning',
    });
    warningEl.style.fontWeight = '600';
    warningEl.style.color = 'var(--text-warning, var(--text-error))';

    const { settings } = this.plugin;
    if (
      !settings.vaultId ||
      !settings.s3Endpoint ||
      !settings.s3BucketName ||
      !settings.s3AccessKeyId ||
      !settings.s3SecretAccessKey
    ) {
      contentEl.createEl('p', {
        text: 'Configure your bucket settings and create or join a vault first.',
      });
      return;
    }

    const encoded = encodeLinkPayload({
      v: 1,
      vaultId: settings.vaultId,
      s3Endpoint: settings.s3Endpoint,
      s3Region: settings.s3Region || 'us-east-1',
      s3BucketName: settings.s3BucketName,
      s3AccessKeyId: settings.s3AccessKeyId,
      s3SecretAccessKey: settings.s3SecretAccessKey,
    });

    const qrContainer = contentEl.createDiv({ cls: 'p2p-qr-wrap' });
    const img = qrContainer.createEl('img');
    img.alt = 'Vault link QR code';

    try {
      img.src = await QRCode.toDataURL(encoded, { width: 300, margin: 2 });
    } catch (err) {
      logger.error('Failed to render link QR code', {
        error: err instanceof Error ? err.message : String(err),
      });
      contentEl.createEl('p', { text: 'Failed to generate QR code.' });
    }

    new Setting(contentEl)
      .setName('Copy link code')
      .setDesc('Use this if camera scanning is unavailable.')
      .addButton((btn) =>
        btn.setButtonText('Copy').onClick(async () => {
          await navigator.clipboard.writeText(encoded);
          new Notice('Link code copied to clipboard.');
        }),
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class ConfirmOverwriteVaultModal extends Modal {
  constructor(
    app: App,
    private readonly currentVaultId: string,
    private readonly nextVaultId: string,
    private readonly onConfirm: () => Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Replace existing vault configuration?' });
    contentEl.createEl('p', {
      text: `This device is already linked to vault "${this.currentVaultId}". Replace it with "${this.nextVaultId}"?`,
    });

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText('Cancel').onClick(() => {
          this.close();
        }),
      )
      .addButton((btn) =>
        btn
          .setButtonText('Replace and sync')
          .setWarning()
          .onClick(async () => {
            this.close();
            await this.onConfirm();
          }),
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class ScanLinkQrModal extends Modal {
  private html5Qrcode: Html5Qrcode | null = null;
  private readonly scannerId = 'p2p-link-qr-reader';
  private handled = false;
  private scannerEl: HTMLDivElement | null = null;
  private statusEl: HTMLParagraphElement | null = null;

  constructor(
    app: App,
    private readonly plugin: P2PSyncPlugin,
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
    if (this.handled) {
      return;
    }

    let payload: LinkQrPayload;
    try {
      payload = decodeLinkPayload(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(msg);
      return;
    }

    this.handled = true;
    await this.stopCameraScanner();
    this.close();

    const applySettings = async (): Promise<void> => {
      this.plugin.settings.vaultId = payload.vaultId;
      this.plugin.settings.s3Endpoint = payload.s3Endpoint;
      this.plugin.settings.s3Region = payload.s3Region;
      this.plugin.settings.s3BucketName = payload.s3BucketName;
      this.plugin.settings.s3AccessKeyId = payload.s3AccessKeyId;
      this.plugin.settings.s3SecretAccessKey = payload.s3SecretAccessKey;
      await this.plugin.saveSettings();
      await this.plugin.reinitializeSync();
      new Notice(`Linked to vault ${payload.vaultId}.`);
    };

    const existingVaultId = this.plugin.settings.vaultId.trim();
    if (existingVaultId.length > 0 && existingVaultId !== payload.vaultId) {
      new ConfirmOverwriteVaultModal(
        this.app,
        existingVaultId,
        payload.vaultId,
        applySettings,
      ).open();
      return;
    }

    await applySettings();
  }

  onClose(): void {
    void this.stopCameraScanner();
    this.contentEl.empty();
  }
}
