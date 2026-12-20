import { Logger } from '../../src/core/ports';
import { LogBuffer, redactHash8 } from '../../src/core/sync/diagnostics';
import { P2PSettings } from '../../src/settings-types';
import {
  attachLogBuffer,
  getAttachedLogBuffer,
  logger,
  updateLoggerSettings,
} from '../../src/utils/logger';

describe('src/utils/logger', () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    attachLogBuffer(null);
    logger.level = 'info';
  });

  afterEach(() => {
    attachLogBuffer(null);
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('implements the core Logger port and forwards structured logs to attached LogBuffer', () => {
    const buf = new LogBuffer();
    attachLogBuffer(buf);
    expect(getAttachedLogBuffer()).toBe(buf);

    const coreLogger: Logger = logger;
    coreLogger.debug('debug event', { path: 'Secret/a.md', seq: 1 });
    coreLogger.info('info event', { name: 'a.md' });
    coreLogger.warn('warn event', { text: 'sensitive' });
    coreLogger.error('error event', { status: 503 });

    const entries = buf.entries();
    expect(entries).toHaveLength(4);
    expect(entries.map((e) => e.level)).toEqual(['debug', 'info', 'warn', 'error']);
    expect(entries[0].msg).toBe('debug event');
    expect(entries[0].data).toEqual({ path: 'Secret/a.md', seq: 1 });

    // Redacted export redacts path/name/text captured through logger
    const exported = JSON.parse(buf.export(true));
    expect(exported.entries[0].data.path).toBe(redactHash8('Secret/a.md'));
    expect(exported.entries[1].data.name).toBe(redactHash8('a.md'));
    expect(exported.entries[2].data.text).toBe(redactHash8('sensitive'));
  });

  it('appends to LogBuffer even when enableDebugLogs is false while gating console output', () => {
    const buf = new LogBuffer();
    attachLogBuffer(buf);

    updateLoggerSettings({ enableDebugLogs: false } as P2PSettings);

    logger.debug('suppressed debug');
    logger.info('suppressed info', { seq: 2 });
    logger.warn('visible warn');
    logger.error('visible error');

    // Console output gated for debug/info
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    // Ring buffer captured all 4 calls
    expect(buf.entries().map((e) => e.msg)).toEqual([
      'suppressed debug',
      'suppressed info',
      'visible warn',
      'visible error',
    ]);
  });

  it('forwards scoped withContext loggers to the same attached LogBuffer', () => {
    const buf = new LogBuffer();
    attachLogBuffer(buf);

    const scoped = logger.withContext('Uploader');
    scoped.info('batch uploaded', { seq: 7 });

    const entries = buf.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0].msg).toBe('batch uploaded');
    expect(entries[0].data).toEqual({ context: 'Uploader', seq: 7 });
  });

  it('does not wrap explicit undefined optional data into { args: [undefined] }', () => {
    const buf = new LogBuffer();
    attachLogBuffer(buf);

    const coreLogger: Logger = logger;
    coreLogger.info('plain message', undefined);
    logger.withContext('Poller').debug('scoped message', undefined);

    const entries = buf.entries();
    expect(entries).toHaveLength(2);
    expect(entries[0].data).toBeUndefined();
    expect(entries[1].data).toEqual({ context: 'Poller' });
  });

  it('stops appending once detached with attachLogBuffer(null)', () => {
    const buf = new LogBuffer();
    attachLogBuffer(buf);
    logger.info('before detach');
    attachLogBuffer(null);
    logger.info('after detach');

    expect(buf.entries().map((e) => e.msg)).toEqual(['before detach']);
  });
});
