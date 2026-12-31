import { LoroDoc, decodeImportBlobMeta } from 'loro-crdt';
import { KeyRing, MAX_BRIDGE_K, MIN_BRIDGE_K, bridgePeer, openPayload } from '../members/crypto';
import type { MemberState } from '../members/log';
import { genesisPeerFor } from '../model/genesis';
import { Clock, Logger } from '../ports';
import { deriveMainPeer } from './device-identity';
import { BackupStatusObservable } from './diagnostics';
import { BatchPart, DecodedEnvelope, VAULT_DOC_ID, VerifyEnvelopeResult, verifyEnvelope } from './envelope';
import type { QuarantineReason } from './quarantine';

export const READ_ONLY_UPDATE_NOTICE = 'Update the plugin to keep syncing.';
export const DEFAULT_NOTICE_RATE_LIMIT_MS = 60_000;
export const MAX_BRIDGE_KS = 64;

export interface VerifyBatchExpectations {
  expectedVaultId?: string;
  expectedDeviceId?: string;
  expectedSeq?: number;
}

export type VerifyMemberBatchResult =
  | 'unsupported'
  | { status: 'ok'; plaintext: Uint8Array }
  | { status: 'quarantine'; reason: QuarantineReason };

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

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const isNonNegSafeInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function validatePartBounds(parts: unknown, plaintextLen: number): BatchPart[] | null {
  if (parts === undefined) return [];
  if (!Array.isArray(parts)) return null;
  const validated: BatchPart[] = [];
  for (const part of parts) {
    if (part === null || typeof part !== 'object' || Array.isArray(part)) return null;
    const p = part as Record<string, unknown>;
    if (
      typeof p.docId !== 'string' || p.docId.length === 0 ||
      !isNonNegSafeInt(p.offset) || !isNonNegSafeInt(p.length) ||
      p.offset + p.length > plaintextLen
    ) {
      return null;
    }
    validated.push({ docId: p.docId, offset: p.offset, length: p.length });
  }
  return validated;
}

function isValidGenesisPart(docId: string, partBytes: Uint8Array, peerStr: string, peer: bigint): boolean {
  const throwaway = new LoroDoc();
  const status = throwaway.import(partBytes);
  if (status.pending !== null && status.pending.size > 0) return false;

  const allChanges = throwaway.getAllChanges();
  if (allChanges.size !== 1) return false;
  const changes = allChanges.get(peerStr as `${number}`);
  if (!changes || changes.length !== 1) return false;
  const [change] = changes;
  if (change.counter !== 0 || change.deps.length !== 0 || change.timestamp !== 0) return false;

  const json = throwaway.toJSON();
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return false;
  const keys = Object.keys(json);
  if (keys.length !== 1 || keys[0] !== 'text') return false;
  const rawText = (json as Record<string, unknown>).text;
  if (typeof rawText !== 'string') return false;
  const text = throwaway.getText('text').toString();
  return text === rawText && peer === genesisPeerFor(docId, text);
}

function verifyPeerProofs(
  publicKey: Uint8Array,
  rawBridgeKs: unknown,
  parts: readonly BatchPart[],
  plaintext: Uint8Array,
): boolean {
  let bridgeKs: unknown[] = [];
  if (rawBridgeKs !== undefined) {
    if (!Array.isArray(rawBridgeKs)) return false;
    bridgeKs = rawBridgeKs;
  }
  if (bridgeKs.length > MAX_BRIDGE_KS) return false;

  const allowedPeers = new Set<bigint>([deriveMainPeer(publicKey)]);
  for (const k of bridgeKs) {
    if (typeof k !== 'number' || !Number.isInteger(k) || k < MIN_BRIDGE_K || k > MAX_BRIDGE_K) return false;
    allowedPeers.add(bridgePeer(publicKey, k));
  }

  for (const part of parts) {
    const partBytes = plaintext.subarray(part.offset, part.offset + part.length);
    try {
      const meta = decodeImportBlobMeta(partBytes, true);
      const endVV = meta.partialEndVersionVector.toJSON();
      for (const peerStr of endVV.keys()) {
        const peer = BigInt(peerStr);
        if (allowedPeers.has(peer)) continue;
        if (part.docId === VAULT_DOC_ID || endVV.size !== 1 || meta.startFrontiers.length !== 0 || meta.changeNum !== 1) {
          return false;
        }
        for (const counter of meta.partialStartVersionVector.toJSON().values()) {
          if (counter !== 0) return false;
        }
        if (!isValidGenesisPart(part.docId, partBytes, peerStr, peer)) return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Verifies a decoded batch envelope:
 * - `minReaderVersion > FORMAT_VERSION` -> `'unsupported'`
 * - `kind === 'batch'`
 * - optional `vaultId`, `deviceId` (key-prefix), and `seq` checks
 * - `deviceId === base32(sha256(publicKey))[0..16]` and Ed25519 signature
 */
export function verifyBatch(
  env: DecodedEnvelope,
  expectations?: VerifyBatchExpectations,
): VerifyEnvelopeResult {
  const res = verifyEnvelope(env, {
    expectedKind: 'batch',
    expectedVaultId: expectations?.expectedVaultId,
    expectedDeviceId: expectations?.expectedDeviceId,
  });
  if (res !== 'ok') return res;
  if (expectations?.expectedSeq !== undefined && env.header.seq !== expectations.expectedSeq) {
    return { invalid: 'seq does not match expected sequence' };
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

  private quarantine(decoded: DecodedEnvelope, reason: QuarantineReason): VerifyMemberBatchResult {
    this.logger.warn('Quarantining batch', { deviceId: decoded.header.deviceId, seq: decoded.header.seq, reason });
    return { status: 'quarantine', reason };
  }

  verify(env: DecodedEnvelope, key: string, expectations?: VerifyBatchExpectations): VerifyEnvelopeResult;
  verify(
    decoded: DecodedEnvelope,
    expectations: VerifyBatchExpectations,
    memberState: MemberState,
    adoptedCutoffs: Record<string, number>,
    keyRing: KeyRing | null,
  ): VerifyMemberBatchResult;
  verify(
    decoded: DecodedEnvelope,
    keyOrExpectations: string | VerifyBatchExpectations,
    expectationsOrMemberState?: VerifyBatchExpectations | MemberState,
    adoptedCutoffs?: Record<string, number>,
    keyRing?: KeyRing | null,
  ): VerifyEnvelopeResult | VerifyMemberBatchResult {
    if (typeof keyOrExpectations === 'string') {
      const result = verifyBatch(decoded, expectationsOrMemberState as VerifyBatchExpectations | undefined);
      if (result === 'unsupported') {
        this.enterReadOnly(READ_ONLY_UPDATE_NOTICE);
        return result;
      }
      if (result !== 'ok') {
        this.reportInvalidBatch(keyOrExpectations, result.invalid);
        return result;
      }
      return 'ok';
    }
    return this.verifyMemberBatch(
      decoded, keyOrExpectations, expectationsOrMemberState as MemberState, adoptedCutoffs ?? {}, keyRing ?? null,
    );
  }

  private verifyMemberBatch(
    decoded: DecodedEnvelope,
    expectations: VerifyBatchExpectations,
    memberState: MemberState,
    adoptedCutoffs: Record<string, number>,
    keyRing: KeyRing | null,
  ): VerifyMemberBatchResult {
    // 1. Envelope signature, kind, encryption, vault/device/seq expectations
    const envResult = verifyBatch(decoded, expectations);
    if (envResult === 'unsupported') {
      this.enterReadOnly(READ_ONLY_UPDATE_NOTICE);
      return 'unsupported';
    }
    const { header } = decoded;
    if (envResult !== 'ok' || header.encryption !== 'data-key' || header.epoch === undefined || !isNonNegSafeInt(header.seq)) {
      return this.quarantine(decoded, 'bad-signature');
    }

    // 2. Membership, removal cutoff, and adoption epoch bound
    const { deviceId, epoch, seq, publicKey } = header;
    const known = memberState.knownDevices.get(deviceId);
    if (!known) return this.quarantine(decoded, 'unknown-device');
    if (!bytesEqual(known.publicKey, publicKey)) return this.quarantine(decoded, 'bad-signature');

    const removal = Object.prototype.hasOwnProperty.call(memberState.removed, deviceId)
      ? memberState.removed[deviceId]
      : undefined;
    if (removal !== undefined) {
      const adoptedRaw = Object.prototype.hasOwnProperty.call(adoptedCutoffs, deviceId)
        ? adoptedCutoffs[deviceId]
        : 0;
      const adopted = typeof adoptedRaw === 'number' && Number.isFinite(adoptedRaw) ? adoptedRaw : 0;
      const effectiveCutoff = Math.max(removal.cutoff, adopted);
      if (seq > effectiveCutoff || (seq > removal.cutoff && epoch > removal.removalEpoch)) {
        return this.quarantine(decoded, 'removed');
      }
    }

    // 3. AEAD decryption with raw wire headerBytes as AAD
    if (keyRing === null) return this.quarantine(decoded, 'no-key');
    const opened = openPayload(keyRing, epoch, decoded.payload, decoded.headerBytes);
    if ('reason' in opened) {
      return this.quarantine(decoded, opened.reason === 'no-key' ? 'no-key' : 'bad-signature');
    }
    const { plaintext } = opened;

    // 4. Part bounds against decrypted plaintext
    const parts = validatePartBounds(header.parts, plaintext.length);
    if (parts === null) return this.quarantine(decoded, 'bad-signature');

    // 5. Loro peer proofs (main, declared bridge, or note-only single-change genesis)
    if (!verifyPeerProofs(publicKey, header.bridgeKs, parts, plaintext)) {
      return this.quarantine(decoded, 'foreign-peer');
    }

    return { status: 'ok', plaintext };
  }
}
