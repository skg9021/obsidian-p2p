const qrToDataUrlMock = jest.fn(async (data: string) => `data:image/png;base64,${data.slice(0, 8)}`);
jest.mock('qrcode', () => ({ toDataURL: (data: string) => qrToDataUrlMock(data) }));
jest.mock('html5-qrcode', () => ({ Html5Qrcode: jest.fn() }));
jest.mock('obsidian', () => {
  const actual = jest.requireActual('../__mocks__/obsidian');
  const texts: string[] = [], buttons: Array<{ text: string; disabled: boolean; onClick?: () => Promise<void> | void }> = [];
  const textInputs: Array<{ value: string; disabled: boolean; onChange?: (v: string) => void }> = [];
  const dropdowns: Array<{ value: string; disabled: boolean; onChange?: (v: string) => void }> = [];
  const makeEl = (): Record<string, unknown> => ({
    style: {}, empty: jest.fn(), setText: jest.fn((t: string) => texts.push(t)), addEventListener: jest.fn(), createDiv: jest.fn(() => makeEl()),
    createEl: jest.fn((_t: string, o?: { text?: string }) => { if (o?.text) texts.push(o.text); return makeEl(); }),
  });
  const bindInput = (arr: typeof textInputs) => {
    const r = { value: '', disabled: false, onChange: undefined as ((v: string) => void) | undefined }; arr.push(r);
    return { inputEl: makeEl(), setPlaceholder() { return this; }, addOption() { return this; }, setValue(v: string) { r.value = v; return this; }, setDisabled(d: boolean) { r.disabled = d; return this; }, onChange(fn: (v: string) => void) { r.onChange = fn; return this; } };
  };
  class MockSetting {
    setName() { return this; } setDesc() { return this; }
    addText(cb: (t: unknown) => void) { cb(bindInput(textInputs)); return this; }
    addDropdown(cb: (d: unknown) => void) { cb(bindInput(dropdowns)); return this; }
    addButton(cb: (b: unknown) => void) {
      const r = { text: '', disabled: false, onClick: undefined as (() => Promise<void> | void) | undefined }; buttons.push(r);
      cb({ setButtonText(t: string) { r.text = t; return this; }, setWarning() { return this; }, setCta() { return this; }, setDisabled(d: boolean) { r.disabled = d; return this; }, onClick(fn: () => Promise<void> | void) { r.onClick = fn; return this; } });
      return this;
    }
  }
  class MockModal { contentEl = makeEl(); constructor(public app: unknown) {} open() { return (this as unknown as { onOpen(): unknown }).onOpen(); } close() { (this as unknown as { onClose(): void }).onClose(); } }
  return { ...actual, Modal: MockModal, Setting: MockSetting, __texts: texts, __buttons: buttons, __textInputs: textInputs, __dropdowns: dropdowns };
});
import { encode as msgpackEncode } from '@msgpack/msgpack';
import { App } from 'obsidian';
import { decodeQrPayload, dispatchScannedQr, encodeQrPayload, type InviteQrPayload, LINK_QR_WARNING, type RelinkQrPayload, ScanLinkQrModal, ShowInviteQrModal, ShowRelinkQrModal } from '../../src/ui/link-modals';
import { ApprovalModal, InvitePersonModal, JoinWaitingModal } from '../../src/ui/members/modals';
type ObsMock = { __texts: string[]; __buttons: Array<{ text: string; disabled: boolean; onClick?: () => Promise<void> | void }>; __textInputs: Array<{ value: string; disabled: boolean; onChange?: (v: string) => void }>; __dropdowns: Array<{ value: string; disabled: boolean; onChange?: (v: string) => void }> };
const ui = () => jest.requireMock('obsidian') as ObsMock;
const resetUi = () => { const m = ui(); m.__texts.length = 0; m.__buttons.length = 0; m.__textInputs.length = 0; m.__dropdowns.length = 0; qrToDataUrlMock.mockClear(); };
const toB64 = (obj: unknown) => Buffer.from(msgpackEncode(obj)).toString('base64url');
const BASE = { v: 1 as const, vaultId: 'v-r2', genesisHash: 'a'.repeat(64), s3Endpoint: 'https://s3.example.test', s3Region: 'us-east-1', s3BucketName: 'bkt', accessKeyId: 'AKIA123', secretAccessKey: 'SECRET456' };
const INVITE: InviteQrPayload = { ...BASE, type: 'invite', inviteId: 'abcdefghijklmnop', token: new Uint8Array(32).fill(0x11), requestKey: new Uint8Array(32).fill(0x22), expiresAt: 1_700_086_400_000 };
const RELINK: RelinkQrPayload = { ...BASE, type: 'relink' };

describe('R2 link-modals & member modals (Slice 5b)', () => {
  beforeEach(resetUi);
  it('round-trips v1 invite/relink payloads and rejects invalid version, type, or R1 codes', () => {
    expect([decodeQrPayload(encodeQrPayload(INVITE)), decodeQrPayload(`  ${encodeQrPayload(RELINK)}\n`)]).toEqual([INVITE, RELINK]);
    expect(() => decodeQrPayload(toB64({ ...RELINK, v: 2 }))).toThrow(/version/i);
    expect(() => decodeQrPayload(toB64({ ...RELINK, type: 'bogus' }))).toThrow(/type/i);
    expect(() => decodeQrPayload(toB64({ v: 1, vaultId: 'v1', s3Endpoint: 'e', s3Region: 'r', s3BucketName: 'b', s3AccessKeyId: 'k', s3SecretAccessKey: 's' }))).toThrow(/type/i);
    expect(() => decodeQrPayload(toB64({ ...INVITE, token: new Uint8Array(8) }))).toThrow(/token/i);
    expect(() => decodeQrPayload('!!!not-base64!!!')).toThrow(/Invalid QR/i);
  });
  it('dispatchScannedQr and ScanLinkQrModal route invite vs relink and reject invalid payloads', async () => {
    const onInvite = jest.fn(), onRelink = jest.fn(), invRaw = encodeQrPayload(INVITE), relRaw = encodeQrPayload(RELINK);
    expect(await dispatchScannedQr(invRaw, { onInvite, onRelink })).toEqual(INVITE);
    expect([onInvite.mock.calls, onRelink.mock.calls]).toEqual([[[INVITE, invRaw]], []]);
    onInvite.mockClear(); expect(await dispatchScannedQr(relRaw, { onInvite, onRelink })).toEqual(RELINK);
    expect([onInvite.mock.calls, onRelink.mock.calls]).toEqual([[], [[RELINK, relRaw]]]);
    onRelink.mockClear();
    await expect(dispatchScannedQr(toB64({ ...RELINK, v: 2 }), { onInvite, onRelink })).rejects.toThrow(/version/i);
    await expect(dispatchScannedQr(toB64({ ...RELINK, type: 'other' }), { onInvite, onRelink })).rejects.toThrow(/type/i);
    new ScanLinkQrModal(new App(), { onInvite, onRelink }).open();
    ui().__textInputs[0].onChange?.(toB64({ ...RELINK, v: 2 })); await ui().__buttons.find((b) => b.text === 'Apply')?.onClick?.();
    expect([onInvite.mock.calls.length, onRelink.mock.calls.length]).toEqual([0, 0]);
    ui().__textInputs[0].onChange?.(relRaw); await ui().__buttons.find((b) => b.text === 'Apply')?.onClick?.();
    await Promise.resolve(); expect(onRelink).toHaveBeenCalledWith(RELINK, relRaw);
  });
  it('renders ShowInviteQr, ShowRelinkQr, InvitePerson, JoinWaiting, and Approval modals', async () => {
    expect(LINK_QR_WARNING).toBe('Anyone with this code can read encrypted objects and object names, but not their contents.');
    const app = new App(), onCreateInvite = jest.fn(async (_opts) => ({ qrPayload: encodeQrPayload(INVITE), inviteId: INVITE.inviteId, expiresAt: INVITE.expiresAt }));
    await new ShowInviteQrModal(app, { payload: INVITE, displayName: 'Bob', role: 'editor' }).open();
    expect([ui().__texts.includes(LINK_QR_WARNING), qrToDataUrlMock.mock.calls[0]?.[0]]).toEqual([true, encodeQrPayload(INVITE)]);
    resetUi(); await new ShowRelinkQrModal(app, () => RELINK).open();
    expect([ui().__texts.includes(LINK_QR_WARNING), qrToDataUrlMock.mock.calls[0]?.[0]]).toEqual([true, encodeQrPayload(RELINK)]);
    resetUi(); await new ShowRelinkQrModal(app, encodeQrPayload(INVITE)).open();
    expect([qrToDataUrlMock.mock.calls.length, ui().__texts.some((t) => /Expected a "relink" QR code/i.test(t))]).toEqual([0, true]);
    resetUi(); new InvitePersonModal(app, { onCreateInvite }).open();
    await ui().__buttons.find((b) => b.text === 'Create invite')?.onClick?.(); expect(onCreateInvite).not.toHaveBeenCalled();
    ui().__textInputs[0].onChange?.('Bob'); ui().__dropdowns[0].onChange?.('owner');
    await ui().__buttons.find((b) => b.text === 'Create invite')?.onClick?.();
    expect(onCreateInvite).toHaveBeenCalledWith({ displayName: 'Bob', role: 'owner' }); expect(qrToDataUrlMock).toHaveBeenCalledWith(encodeQrPayload(INVITE));
    resetUi(); new InvitePersonModal(app, { personId: 'p-alice', initialDisplayName: 'Alice', initialRole: 'owner', onCreateInvite }).open();
    expect([ui().__textInputs[0].disabled, ui().__dropdowns[0].disabled]).toEqual([true, true]);
    await ui().__buttons.find((b) => b.text === 'Create invite')?.onClick?.(); expect(onCreateInvite).toHaveBeenLastCalledWith({ displayName: 'Alice', role: 'owner', personId: 'p-alice' });
    resetUi(); const onCancel = jest.fn(), wait = new JoinWaitingModal(app, { fingerprint: '3F7A-9B2C-4D1E', expiresAt: 2000, now: () => 1000, onCancel });
    wait.open(); expect(ui().__texts.some((t) => t.includes('3F7A-9B2C-4D1E'))).toBe(true);
    wait.setStatus('expired'); expect(ui().__texts.some((t) => /Invite expired/i.test(t))).toBe(true);
    await ui().__buttons.filter((b) => b.text === 'Cancel').pop()?.onClick?.(); expect(onCancel).toHaveBeenCalledTimes(1);
    resetUi(); new JoinWaitingModal(app, { fingerprint: '3F7A-9B2C-4D1E', expiresAt: 2000, now: () => 2000, onCancel }).open();
    expect(ui().__texts.some((t) => /Invite expired/i.test(t))).toBe(true);
    resetUi(); const onApprove = jest.fn(), onReject = jest.fn(), req = { displayName: 'Bob', role: 'editor' as const, deviceName: "Bob's iPhone", fingerprint: '3F7A-9B2C-4D1E' };
    new ApprovalModal(app, { request: req, onApprove, onReject }).open();
    expect(ui().__texts.some((t) => t.includes("Bob's iPhone") && t.includes('Bob') && t.includes('editor') && t.includes('3F7A-9B2C-4D1E'))).toBe(true);
    await ui().__buttons.find((b) => b.text === 'Approve')?.onClick?.();
    resetUi(); new ApprovalModal(app, { request: req, onApprove, onReject }).open();
    await ui().__buttons.find((b) => b.text === 'Reject')?.onClick?.();
    expect([onApprove.mock.calls.length, onReject.mock.calls.length]).toEqual([1, 1]);
  });
});
