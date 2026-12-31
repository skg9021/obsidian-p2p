jest.mock('qrcode', () => ({ toDataURL: jest.fn(async () => 'data:image/png;base64,qr') }));
jest.mock('html5-qrcode', () => ({ Html5Qrcode: jest.fn() }));
jest.mock('obsidian', () => {
  const actual = jest.requireActual('../__mocks__/obsidian');
  const texts: string[] = [], notices: string[] = [];
  const buttons: Array<{ text: string; disabled: boolean; onClick?: () => Promise<void> | void }> = [];
  const inputs: Array<{ name: string; value: string; type?: string; onChange?: (v: string) => void }> = [];
  const makeEl = (): Record<string, unknown> => ({
    style: {}, empty: jest.fn(), setText: jest.fn((t: string) => { if (t) texts.push(t); }), addEventListener: jest.fn(),
    createDiv: jest.fn(() => makeEl()),
    createEl: jest.fn((_t: string, o?: { text?: string }) => { if (o?.text) texts.push(o.text); return makeEl(); }),
  });
  class MockNotice { constructor(msg: string) { notices.push(msg); } }
  class MockSetting {
    private name = '';
    setName(n: string) { this.name = n; return this; }
    setDesc() { return this; }
    addText(cb: (t: unknown) => void) {
      const rec = { name: this.name, value: '', type: undefined as string | undefined, onChange: undefined as ((v: string) => void) | undefined };
      const inputEl = makeEl(); inputs.push(rec);
      cb({ inputEl, setPlaceholder() { return this; }, setValue(v: string) { rec.value = v; return this; }, setDisabled() { return this; }, onChange(fn: (v: string) => void) { rec.onChange = fn; return this; } });
      rec.type = typeof inputEl.type === 'string' ? inputEl.type : undefined;
      return this;
    }
    addButton(cb: (b: unknown) => void) {
      const rec = { text: '', disabled: false, onClick: undefined as (() => Promise<void> | void) | undefined }; buttons.push(rec);
      cb({ setButtonText(t: string) { rec.text = t; return this; }, setWarning() { return this; }, setCta() { return this; }, setDisabled(d: boolean) { rec.disabled = d; return this; }, onClick(fn: () => Promise<void> | void) { rec.onClick = fn; return this; } });
      return this;
    }
  }
  class MockModal {
    contentEl = makeEl();
    constructor(public app: unknown) {}
    open() { return (this as unknown as { onOpen(): unknown }).onOpen(); }
    close() { (this as unknown as { onClose(): void }).onClose(); }
  }
  return { ...actual, Modal: MockModal, Notice: MockNotice, Setting: MockSetting, __texts: texts, __notices: notices, __buttons: buttons, __inputs: inputs };
});

import { App } from 'obsidian';
import { createRecoveryKey } from '../../src/core/members/crypto';
import { encodeQrPayload, type InviteQrPayload, type RelinkQrPayload } from '../../src/core/members/service';
import { formatRemovalSuccessMessage, RecoverOwnerModal, RemoveModal, validateRecoveryModalInput } from '../../src/ui/members/modals';

type ObsMock = {
  __texts: string[]; __notices: string[];
  __buttons: Array<{ text: string; disabled: boolean; onClick?: () => Promise<void> | void }>;
  __inputs: Array<{ name: string; value: string; type?: string; onChange?: (v: string) => void }>;
};
const ui = () => jest.requireMock('obsidian') as ObsMock;
const resetUi = () => { const m = ui(); m.__texts.length = 0; m.__notices.length = 0; m.__buttons.length = 0; m.__inputs.length = 0; };
const inputByName = (name: string) => ui().__inputs.find((i) => i.name === name);
const buttonByText = (text: string) => ui().__buttons.find((b) => b.text === text);

const GENESIS = 'a1b2c3d4'.repeat(8);
const RELINK: RelinkQrPayload = {
  v: 1, type: 'relink', vaultId: 'vault-r2', genesisHash: GENESIS,
  s3Endpoint: 'https://s3.us-west-004.backblazeb2.com', s3Region: 'us-west-004', s3BucketName: 'team-vault',
  accessKeyId: 'AKIA-RELINK', secretAccessKey: 'SECRET-RELINK',
};
const INVITE: InviteQrPayload = {
  ...RELINK, type: 'invite', inviteId: 'abcdefghijklmnop',
  token: new Uint8Array(32).fill(0x11), requestKey: new Uint8Array(32).fill(0x22), expiresAt: 1_700_086_400_000,
};

describe('RemoveModal & formatRemovalSuccessMessage (Slice 7b)', () => {
  beforeEach(resetUi);

  it('formats singular, plural, and edge-case post-removal notices', () => {
    expect(formatRemovalSuccessMessage('Bob', 4)).toBe('Bob was removed. The vault key was rotated for the remaining 4 devices.');
    expect(formatRemovalSuccessMessage("Bob's iPhone", 1)).toBe("Bob's iPhone was removed. The vault key was rotated for the remaining 1 device.");
    expect(formatRemovalSuccessMessage('  Alice  ', 0)).toBe('Alice was removed. The vault key was rotated for the remaining 0 devices.');
    expect(formatRemovalSuccessMessage('', -3)).toBe('Member was removed. The vault key was rotated for the remaining 0 devices.');
  });

  it('confirms person and single-device removal, warns of key rotation, and emits success notice', async () => {
    const onConfirmPerson = jest.fn(async () => undefined);
    new RemoveModal(new App(), { targetKind: 'person', targetName: 'Bob', remainingDeviceCount: 4, onConfirm: onConfirmPerson }).open();
    expect(ui().__texts.some((t) => t.includes('Bob') && /all of their devices/i.test(t))).toBe(true);
    expect(ui().__texts.some((t) => /vault key will rotate/i.test(t) && t.includes('4 devices'))).toBe(true);
    await buttonByText('Remove')?.onClick?.();
    expect(onConfirmPerson).toHaveBeenCalledTimes(1);
    expect(ui().__notices).toEqual(['Bob was removed. The vault key was rotated for the remaining 4 devices.']);

    resetUi();
    const onConfirmDev = jest.fn(async () => 1);
    new RemoveModal(new App(), { targetKind: 'device', targetName: 'Bob', deviceName: "Bob's iPhone", remainingDeviceCount: 2, onConfirm: onConfirmDev }).open();
    expect(ui().__texts.some((t) => t.includes("Bob's iPhone") && t.includes('Bob') && /Other devices/i.test(t))).toBe(true);
    await buttonByText('Remove')?.onClick?.();
    expect(onConfirmDev).toHaveBeenCalledTimes(1);
    expect(ui().__notices).toEqual(["Bob's iPhone was removed. The vault key was rotated for the remaining 1 device."]);
  });

  it('blocks removing last owner without recovery key, allows with recovery key, and handles onConfirm errors', async () => {
    const blockedConfirm = jest.fn();
    new RemoveModal(new App(), { targetKind: 'device', targetName: 'Alice', deviceName: 'Laptop', remainingDeviceCount: 0, isLastOwner: true, hasRecoveryKey: false, onConfirm: blockedConfirm }).open();
    expect(ui().__texts.some((t) => /last owner device without a recovery key/i.test(t))).toBe(true);
    expect(buttonByText('Remove')?.disabled).toBe(true);
    await buttonByText('Remove')?.onClick?.();
    expect(blockedConfirm).not.toHaveBeenCalled();

    resetUi();
    const allowedConfirm = jest.fn(async () => undefined);
    new RemoveModal(new App(), { targetKind: 'device', targetName: 'Alice', deviceName: 'Laptop', remainingDeviceCount: 1, isLastOwner: true, hasRecoveryKey: true, onConfirm: allowedConfirm }).open();
    expect(ui().__texts.some((t) => /need your recovery key/i.test(t))).toBe(true);
    await buttonByText('Remove')?.onClick?.();
    expect(allowedConfirm).toHaveBeenCalledTimes(1);
    expect(ui().__notices).toEqual(['Laptop was removed. The vault key was rotated for the remaining 1 device.']);

    resetUi();
    const failing = jest.fn(async () => { throw new Error('network down'); });
    new RemoveModal(new App(), { targetKind: 'person', targetName: 'Bob', remainingDeviceCount: 2, onConfirm: failing }).open();
    const removeBtn = buttonByText('Remove');
    await removeBtn?.onClick?.();
    expect(removeBtn?.disabled).toBe(false);
    expect(ui().__notices[0]).toContain('network down');
  });
});

describe('RecoverOwnerModal & validateRecoveryModalInput (Slice 7b)', () => {
  beforeEach(resetUi);
  const recoveryCode = createRecoveryKey().code;
  const relinkRaw = encodeQrPayload(RELINK);
  const inviteRaw = encodeQrPayload(INVITE);
  const manual = () => ({
    recoveryCode, displayName: 'Alice', s3Endpoint: RELINK.s3Endpoint, s3Region: RELINK.s3Region, s3BucketName: RELINK.s3BucketName,
    accessKeyId: RELINK.accessKeyId, secretAccessKey: RELINK.secretAccessKey, vaultId: RELINK.vaultId, genesisHash: RELINK.genesisHash,
  });

  it('validates recovery code, Re-link QR payloads, and manual bucket inputs', () => {
    const expected = {
      ok: true,
      value: {
        code: recoveryCode, displayName: 'Alice',
        address: { endpoint: RELINK.s3Endpoint, region: RELINK.s3Region, bucket: RELINK.s3BucketName },
        credential: { accessKeyId: RELINK.accessKeyId, secretAccessKey: RELINK.secretAccessKey },
        vaultId: RELINK.vaultId, genesisHash: GENESIS,
      },
    };
    expect(validateRecoveryModalInput({ ...manual(), recoveryCode: recoveryCode.toLowerCase().replace(/-/g, ' '), genesisHash: GENESIS.toUpperCase() })).toEqual(expected);
    expect(validateRecoveryModalInput({ recoveryCode, displayName: 'Alice', relinkQr: relinkRaw })).toEqual(expected);

    const badChecksum = recoveryCode.slice(0, -1) + (recoveryCode.endsWith('A') ? 'B' : 'A');
    expect(validateRecoveryModalInput({ ...manual(), recoveryCode: '' })).toMatchObject({ ok: false });
    expect(validateRecoveryModalInput({ ...manual(), recoveryCode: badChecksum })).toMatchObject({ ok: false });
    expect(validateRecoveryModalInput({ ...manual(), displayName: '  ' })).toMatchObject({ ok: false });
    expect(validateRecoveryModalInput({ recoveryCode, displayName: 'Alice', relinkQr: inviteRaw })).toEqual({ ok: false, error: 'Expected a re-link QR code, not an invite code.' });
    expect(validateRecoveryModalInput({ recoveryCode, displayName: 'Alice', relinkQr: '!!!bad!!!' })).toMatchObject({ ok: false });
    for (const key of ['s3Endpoint', 's3Region', 's3BucketName', 'accessKeyId', 'secretAccessKey', 'vaultId', 'genesisHash'] as const) {
      expect(validateRecoveryModalInput({ ...manual(), [key]: '' })).toMatchObject({ ok: false });
    }
    expect(validateRecoveryModalInput({ ...manual(), genesisHash: 'not-a-hex-hash' })).toMatchObject({ ok: false });
  });

  it('autofills bucket fields from Re-link QR, rejects invite QR, and submits manual or QR-populated inputs', async () => {
    const onRecover = jest.fn(async () => undefined);
    new RecoverOwnerModal(new App(), { onRecover }).open();
    expect(inputByName('Secret access key')?.type).toBe('password');

    inputByName('Re-link code (optional)')?.onChange?.(inviteRaw);
    await buttonByText('Apply code')?.onClick?.();
    expect(inputByName('S3 endpoint')?.value).toBe('');
    expect(ui().__notices[0]).toMatch(/re-link QR code/i);

    inputByName('Re-link code (optional)')?.onChange?.(relinkRaw);
    await buttonByText('Apply code')?.onClick?.();
    expect(['S3 endpoint', 'Region', 'Bucket name', 'Access key ID', 'Secret access key', 'Vault ID', 'Genesis hash'].map((n) => inputByName(n)?.value))
      .toEqual([RELINK.s3Endpoint, RELINK.s3Region, RELINK.s3BucketName, RELINK.accessKeyId, RELINK.secretAccessKey, RELINK.vaultId, RELINK.genesisHash]);

    inputByName('Recovery code')?.onChange?.(recoveryCode);
    inputByName('Display name')?.onChange?.('Alice');
    await buttonByText('Recover owner access')?.onClick?.();
    expect(onRecover).toHaveBeenCalledWith({
      code: recoveryCode, displayName: 'Alice',
      address: { endpoint: RELINK.s3Endpoint, region: RELINK.s3Region, bucket: RELINK.s3BucketName },
      credential: { accessKeyId: RELINK.accessKeyId, secretAccessKey: RELINK.secretAccessKey },
      vaultId: RELINK.vaultId, genesisHash: GENESIS,
    });

    resetUi();
    const failing = jest.fn(async () => { throw new Error('recovery key mismatch'); });
    new RecoverOwnerModal(new App(), { onRecover: failing }).open();
    await buttonByText('Recover owner access')?.onClick?.();
    expect(failing).not.toHaveBeenCalled();
    expect(ui().__notices[0]).toMatch(/Recovery code is required/i);

    inputByName('Recovery code')?.onChange?.(recoveryCode);
    inputByName('Display name')?.onChange?.('Alice');
    inputByName('S3 endpoint')?.onChange?.(RELINK.s3Endpoint);
    inputByName('Region')?.onChange?.(RELINK.s3Region);
    inputByName('Bucket name')?.onChange?.(RELINK.s3BucketName);
    inputByName('Access key ID')?.onChange?.('AKIA-MANUAL');
    inputByName('Secret access key')?.onChange?.('SECRET-MANUAL');
    inputByName('Vault ID')?.onChange?.(RELINK.vaultId);
    inputByName('Genesis hash')?.onChange?.(GENESIS);
    const submitBtn = buttonByText('Recover owner access');
    await submitBtn?.onClick?.();
    expect(failing).toHaveBeenCalledWith(expect.objectContaining({ credential: { accessKeyId: 'AKIA-MANUAL', secretAccessKey: 'SECRET-MANUAL' } }));
    expect(submitBtn?.disabled).toBe(false);
    expect(ui().__notices[ui().__notices.length - 1]).toContain('recovery key mismatch');
  });
});
