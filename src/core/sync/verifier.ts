import { Clock, Logger } from '../ports';
import { BackupStatusObservable } from './diagnostics';
import { DecodedEnvelope, VerifyEnvelopeResult, verifyEnvelope } from './envelope';

export const READ_ONLY_UPDATE_NOTICE = 'Update the plugin to keep syncing.';
export const DEFAULT_NOTICE_RATE_LIMIT_MS = 60_000;

export interface VerifyBatchExpectations {
  expectedVaultId?: string;
  expectedDeviceId?: string;
}

export interface VerifierNotice {
  kind: 'read-only' | 'invalid-batch';
  message: string;
}

export interface BatchVerifierOptions {
  logger: Logger;
  clock: Clock;
  status?: BackupStatusObservable;
  onNotice?: (notice: VerifierNotice) => void;
  rateLimitMs?: number;
}

/**
 * Verifies a decoded batch envelope:
 * - `minReaderVersion > FORMAT_VERSION` -> `'unsupported'`
 * - `kind === 'batch'`
 * - optional `vaultId` and `deviceId` (key-prefix) checks
 * - `deviceId === base32(sha256(publicKey))[0..16]` and Ed25519 signature
 */
export function verifyBatch(
  env: DecodedEnvelope,
  expectations?: VerifyBatchExpectations,
): VerifyEnvelopeResult {
  const baseResult = verifyEnvelope(env);
  if (baseResult !== 'ok') {
    return baseResult;
  }

  if (env.header.kind !== 'batch') {
    return { invalid: `expected batch envelope, got ${env.header.kind}` };
  }

  if (
    expectations?.expectedVaultId !== undefined &&
    env.header.vaultId !== expectations.expectedVaultId
  ) {
    return { invalid: 'vaultId does not match expected vault' };
  }

  if (
    expectations?.expectedDeviceId !== undefined &&
    env.header.deviceId !== expectations.expectedDeviceId
  ) {
    return { invalid: 'deviceId does not match key prefix' };
  }

  return 'ok';
}

/**
 * Stateful batch verifier that tracks read-only mode on `unsupported`
 * envelopes, logs invalid batches, and emits rate-limited notices (1/min/kind).
 */
export class BatchVerifier {
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly status?: BackupStatusObservable;
  private readonly onNotice?: (notice: VerifierNotice) => void;
  private readonly rateLimitMs: number;

  private readOnly = false;
  private readOnlyReason: string | undefined;
  private readonly lastNoticeAtByKey = new Map<string, number>();

  constructor(opts: BatchVerifierOptions) {
    this.logger = opts.logger;
    this.clock = opts.clock;
    this.status = opts.status;
    this.onNotice = opts.onNotice;
    this.rateLimitMs = opts.rateLimitMs ?? DEFAULT_NOTICE_RATE_LIMIT_MS;
  }

  isReadOnly(): boolean {
    return this.readOnly;
  }

  getReadOnlyReason(): string | undefined {
    return this.readOnlyReason;
  }

  private emitRateLimited(rateKey: string, notice: VerifierNotice): void {
    const now = this.clock.now();
    const prev = this.lastNoticeAtByKey.get(rateKey);
    if (prev !== undefined && now - prev < this.rateLimitMs) {
      return;
    }
    this.lastNoticeAtByKey.set(rateKey, now);
    this.onNotice?.(notice);
  }

  enterReadOnly(reason: string = READ_ONLY_UPDATE_NOTICE): void {
    const firstTime = !this.readOnly;
    this.readOnly = true;
    this.readOnlyReason = reason;
    this.status?.update({ readOnlyReason: reason });
    if (firstTime) {
      this.logger.warn('Entering read-only mode', { reason });
      this.emitRateLimited('read-only', { kind: 'read-only', message: reason });
    }
  }

  reportInvalidBatch(key: string, reason: string): void {
    this.logger.warn('Skipping invalid batch', { key, reason });
    this.emitRateLimited(`invalid-batch:${reason}`, {
      kind: 'invalid-batch',
      message: `Skipped invalid sync batch: ${reason}`,
    });
  }

  verify(
    env: DecodedEnvelope,
    key: string,
    expectations?: VerifyBatchExpectations,
  ): VerifyEnvelopeResult {
    const result = verifyBatch(env, expectations);
    if (result === 'unsupported') {
      this.enterReadOnly(READ_ONLY_UPDATE_NOTICE);
      return result;
    }
    if (result !== 'ok') {
      this.reportInvalidBatch(key, result.invalid);
      return result;
    }
    return 'ok';
  }
}
