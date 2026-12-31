jest.mock('../../src/ui/loroStore', () => ({ downloadQueue: { set: jest.fn() }, syncStatus: { set: jest.fn() } }));
jest.mock('obsidian', () => {
  const actual = jest.requireActual('../__mocks__/obsidian');
  const makeEl = () => ({ style: {}, empty: jest.fn(), setText: jest.fn(), addEventListener: jest.fn(), createEl: jest.fn(() => makeEl()) });
  const buttons: Array<{ text: string; disabled: boolean; onClick?: () => void }> = [];
  const textHandlers: Array<(v: string) => void> = [];
  class MockSetting {
    setName() { return this; }
    setDesc() { return this; }
    addText(cb: (t: unknown) => void) { cb({ inputEl: makeEl(), setPlaceholder() { return this; }, onChange(fn: (v: string) => void) { textHandlers.push(fn); return this; } }); return this; }
    addButton(cb: (b: unknown) => void) {
      const rec = { text: '', disabled: false, onClick: undefined as (() => void) | undefined };
      buttons.push(rec);
      cb({ setButtonText(t: string) { rec.text = t; return this; }, setWarning() { return this; }, setCta() { return this; }, setDisabled(d: boolean) { rec.disabled = d; return this; }, onClick(fn: () => void) { rec.onClick = fn; return this; } });
      return this;
    }
  }
  class MockModal {
    contentEl = makeEl();
    constructor(public app: unknown) {}
    open() { (this as unknown as { onOpen(): void }).onOpen(); }
    close() { (this as unknown as { onClose(): void }).onClose(); }
  }
  return { ...actual, Modal: MockModal, Setting: MockSetting, __buttons: buttons, __textHandlers: textHandlers };
});

import { App, type Plugin } from 'obsidian';
import { LocalSecureStore } from '../../src/adapters/obsidian/local-secure-store';
import { checkBucketWithStore, P2PBootstrapper, saveBucketCredentialForVault } from '../../src/bootstrapper';
import { createRecoveryKey, loadBucketCredential } from '../../src/core/members/crypto';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';
import { DEFAULT_SETTINGS } from '../../src/settings-types';
import { extractRecoveryChecksumGroup, isRecoveryGroup14Match, RecoveryCodeModal } from '../../src/ui/members/modals';

describe('Slice 3e: R2 settings, LocalSecureStore credentials & RecoveryCodeModal', () => {
  it('uses R2 defaults, stores credentials in LocalSecureStore, and checks bucket without vaultId', async () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ pollIntervalSeconds: 90, gcGraceDays: 180, gcIntervalDays: 7, storageQuotaGb: 10 });
    expect('s3AccessKeyId' in DEFAULT_SETTINGS || 's3SecretAccessKey' in DEFAULT_SETTINGS).toBe(false);

    const app = new App();
    const boot = new P2PBootstrapper(app, {} as Plugin, { onOpenSyncTab: () => undefined, onRefreshHistory: () => undefined });
    await boot.start({ ...DEFAULT_SETTINGS, vaultId: 'v1', s3BucketName: 'b' });
    expect(boot.getSyncCore()).toBeNull();
    saveBucketCredentialForVault(app, 'v1', { accessKeyId: 'ak', secretAccessKey: 'sk' });
    expect(loadBucketCredential(new LocalSecureStore(app, 'v1'))).toEqual({ accessKeyId: 'ak', secretAccessKey: 'sk' });
    expect(loadBucketCredential(new LocalSecureStore(app, 'v2'))).toBeNull();

    const store = new InMemoryObjectStore({ metadata: { versioning: 'disabled', lifecycle: 'none', hiddenVersionDays: null } });
    const res = await checkBucketWithStore(store);
    expect(res).toMatchObject({ ok: true, list: 'pass', vaultJson: 'skipped' });
    expect(res.warnings).toHaveLength(2);
    store.failNext('list');
    expect((await checkBucketWithStore(store)).errors[0]).toContain('HTTP 503');
  });

  it('RecoveryCodeModal requires group 14 to confirm, or allows explicit skip/cancel', () => {
    const mock = jest.requireMock('obsidian') as { __buttons: Array<{ text: string; disabled: boolean; onClick?: () => void }>; __textHandlers: Array<(v: string) => void> };
    mock.__buttons.length = 0; mock.__textHandlers.length = 0;
    const { code } = createRecoveryKey();
    const g14 = extractRecoveryChecksumGroup(code);
    expect(isRecoveryGroup14Match(code, g14.toLowerCase())).toBe(true);
    expect(isRecoveryGroup14Match(code, 'ZZZZ')).toBe(false);
    expect(() => extractRecoveryChecksumGroup('BAD')).toThrow();

    const outcomes: string[] = [];
    new RecoveryCodeModal(new App(), code, (r) => outcomes.push(r)).open();
    const confirm = mock.__buttons.find((b) => b.text === 'Confirm saved');
    expect(confirm?.disabled).toBe(true);
    mock.__textHandlers[0]('0000'); expect(confirm?.disabled).toBe(true);
    mock.__textHandlers[0](g14.toLowerCase()); expect(confirm?.disabled).toBe(false);
    confirm?.onClick?.();

    mock.__buttons.length = 0;
    new RecoveryCodeModal(new App(), code, (r) => outcomes.push(r)).open();
    mock.__buttons.find((b) => b.text === 'Skip (not recommended)')?.onClick?.();
    const modal = new RecoveryCodeModal(new App(), code, (r) => outcomes.push(r));
    modal.open(); modal.close();
    expect(outcomes).toEqual(['confirmed', 'skipped', 'cancelled']);
  });
});
