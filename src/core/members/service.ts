import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { ed25519 } from '@noble/curves/ed25519';
import { Clock, LocalStore, Logger, ObjectStore, ObjectStoreError, Random, SecureStore, StoreName } from '../ports';
import type { ReadableObservable } from '../sync-core';
import { DeviceIdentity, formatFingerprint } from '../sync/device-identity';
import {
  EnvelopeHeader, FORMAT_VERSION, MIN_READER_VERSION, base32Encode, decodeEnvelope,
  deriveDeviceId, encodeEnvelope, grantKey, inviteKey, joinRequestKey, parseSeq,
  secretKeyRingKey, vaultJsonKey, verifyEnvelope,
} from '../sync/envelope';
import { compareLex, listAllKeys, putCreateOnly } from '../sync/store-utils';
import {
  EnvelopeSigner, KeyRing, RECOVERY_RECIPIENT_ID, SECURE_KEY_BUCKET_CREDENTIAL, SECURE_KEY_RING,
  cacheKeyRing, createEpoch, dataKey, decodeKeyRing, encodeKeyRing, fetchLatestKeyRing,
  loadBucketCredential, loadKeyRing, open, openPayload, parseRecoveryCode, seal, sealAad, sealPayload,
} from './crypto';
import {
  Device, META_GENESIS_HASH_KEY, MemberLogStore, MemberOp, MemberRole, MemberState,
  ParentRef, Person, RemoveTarget, needsNewEpoch,
} from './log';

export const META_PENDING_JOIN_KEY = 'pendingJoin';
export const META_DISMISSED_INVITES_KEY = 'dismissedInvites';
export const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PLUGIN_VERSION = '0.2.0', DEFAULT_LORO_VERSION = '1.21.1', SECRET_KEY_LEN = 32, PERSON_ID_BYTES = 16, PUBKEY_LEN = 32, SIG_LEN = 64, AEAD_OVERHEAD = 40;
const INVITE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/, textEncoder = new TextEncoder(), textDecoder = new TextDecoder();

export interface BucketAddress {
  endpoint: string;
  region: string;
  bucket: string;
}

export interface PendingJoinRequest {
  inviteId: string;
  personId: string;
  displayName: string;
  role: MemberRole;
  deviceId: string;
  deviceName: string;
  fingerprint: string;
  expiresAt: number;
}

export interface PendingJoinState { vaultId: string; inviteId: string; genesisHash: string; deviceId: string; deviceName: string; fingerprint: string; expiresAt: number; createdAt: number; }
export type GrantCheckStatus = 'pending' | 'approved' | 'expired';
export interface CreateInviteOptions { displayName: string; role: MemberRole; personId?: string; }
export interface CreateInviteResult { qrPayload: string; inviteId: string; expiresAt: number; }
export interface SubmitJoinRequestResult { inviteId: string; fingerprint: string; expiresAt: number; }
interface BaseQrPayload { v: 1; vaultId: string; genesisHash: string; s3Endpoint: string; s3Region: string; s3BucketName: string; accessKeyId: string; secretAccessKey: string; }
export interface InviteQrPayload extends BaseQrPayload { type: 'invite'; inviteId: string; token: Uint8Array; requestKey: Uint8Array; expiresAt: number; }
export interface RelinkQrPayload extends BaseQrPayload { type: 'relink'; }
export type QrPayload = InviteQrPayload | RelinkQrPayload;

export interface VaultMetadataJson {
  formatVersion: number;
  vaultId: string;
  createdAt: number;
  genesisHash: string;
}

export interface CreateVaultOptions {
  displayName: string;
  deviceName: string;
  recoveryPublicKey?: Uint8Array;
}

export interface RecoverOwnerOptions { code: string; displayName: string; deviceName: string; }

export interface MemberRefreshResult {
  state: MemberState | null;
  changed: boolean;
  invalid: Array<{ hash: string; reason: string }>;
}

export interface MemberServiceOptions {
  vaultId: string;
  objectStore: ObjectStore;
  localStore: LocalStore;
  secureStore: SecureStore;
  identity: DeviceIdentity;
  random: Random;
  clock: Clock;
  pluginVersion?: string;
  loroVersion?: string;
  bucketAddress?: BucketAddress;
  memberLog?: MemberLogStore;
  onHeartbeat?: () => Promise<void>;
  logger?: Logger;
}

export interface MemberService {
  readonly members$: ReadableObservable<MemberState | null>;
  readonly joinRequests$: ReadableObservable<PendingJoinRequest[]>;
  createVault(opts: CreateVaultOptions): Promise<{ genesisHash: string }>;
  load(): Promise<MemberState | null>;
  state(): MemberState | null;
  getKeyRing(): KeyRing | null;
  refreshMemberLog(): Promise<MemberRefreshResult>;
  heads(): string[];
  missingHeads(heads: readonly string[]): string[];
  createInvite(opts: CreateInviteOptions): Promise<CreateInviteResult>;
  refreshJoinRequests(): Promise<PendingJoinRequest[]>;
  approve(inviteId: string): Promise<void>;
  reject(inviteId: string): Promise<void>;
  relinkCode(): string;
  submitJoinRequest(qrPayload: string, deviceName: string): Promise<SubmitJoinRequestResult>;
  checkGrantOnce(): Promise<GrantCheckStatus>;
  pendingJoinStatus(): Promise<PendingJoinState | null>;
  cancelPendingJoin(): Promise<void>;
  removeMember(target: RemoveTarget): Promise<void>;
  reepochIfNeeded(): Promise<void>;
  recoverOwner(opts: RecoverOwnerOptions): Promise<void>;
}

interface DismissedInvite { inviteId: string; dismissedAt: number; }
interface InviteRecord { personId: string; displayName: string; role: MemberRole; expiresAt: number; tokenPublicKey: Uint8Array; requestKey: Uint8Array; }
interface JoinRequestRecord { deviceId: string; publicKey: Uint8Array; encryptedDeviceName: Uint8Array; proof: Uint8Array; }
interface VerifiedJoinRequest { request: PendingJoinRequest; publicKey: Uint8Array; }

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isBytesLen = (v: unknown, len: number): v is Uint8Array => v instanceof Uint8Array && v.length === len;
const bytesEq = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const NOOP_SECURE_STORE: SecureStore = { get: () => null, set: () => undefined, delete: () => undefined };
const toBase64Url = (b: Uint8Array): string =>
  btoa(Array.from(b, (x) => String.fromCharCode(x)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function fromBase64Url(input: string): Uint8Array {
  const s = input.trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!s || s.length % 4 === 1 || !/^[A-Za-z0-9+/]*=*$/.test(s)) throw new Error('Invalid QR code payload');
  return Uint8Array.from(atob(s + (s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4)))), (c) => c.charCodeAt(0));
}
function reqStr(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== 'string' || !v.trim()) throw new Error(`Invalid QR code: missing "${key}"`);
  return v.trim();
}
/** Encodes a `v: 1` invite or re-link QR payload (MessagePack + base64url, §7). */
export const encodeQrPayload = (payload: QrPayload): string => toBase64Url(msgpackEncode(payload));
/** Decodes and validates a `v: 1` invite or re-link QR payload (§7). */
export function decodeQrPayload(raw: string): QrPayload {
  let d: unknown;
  try { d = msgpackDecode(fromBase64Url(raw)); } catch { throw new Error('Invalid QR code payload'); }
  if (!isRec(d)) throw new Error('Invalid QR code payload');
  if (d.v !== 1) throw new Error(`Unsupported QR code version: ${String(d.v)}`);
  if (d.type !== 'invite' && d.type !== 'relink') throw new Error(`Invalid QR code type: ${String(d.type)}`);
  const base: BaseQrPayload = {
    v: 1, vaultId: reqStr(d, 'vaultId'), genesisHash: reqStr(d, 'genesisHash'),
    s3Endpoint: reqStr(d, 's3Endpoint'), s3Region: reqStr(d, 's3Region'), s3BucketName: reqStr(d, 's3BucketName'),
    accessKeyId: reqStr(d, 'accessKeyId'), secretAccessKey: reqStr(d, 'secretAccessKey'),
  };
  if (d.type === 'relink') return { ...base, type: 'relink' };
  const inviteId = reqStr(d, 'inviteId');
  if (!INVITE_ID_RE.test(inviteId)) throw new Error('Invalid QR code: malformed inviteId');
  if (!isBytesLen(d.token, SECRET_KEY_LEN)) throw new Error('Invalid QR code: malformed token');
  if (!isBytesLen(d.requestKey, SECRET_KEY_LEN)) throw new Error('Invalid QR code: malformed requestKey');
  if (!isPosNum(d.expiresAt)) throw new Error('Invalid QR code: malformed expiresAt');
  return { ...base, type: 'invite', inviteId, expiresAt: d.expiresAt, token: new Uint8Array(d.token), requestKey: new Uint8Array(d.requestKey) };
}
function inviteProofMessage(publicKey: Uint8Array, inviteId: string): Uint8Array {
  const idBytes = textEncoder.encode(inviteId), out = new Uint8Array(publicKey.length + idBytes.length);
  out.set(publicKey, 0); out.set(idBytes, publicKey.length); return out;
}
function openDeviceName(requestKey: Uint8Array, encrypted: Uint8Array, inviteId: string): string | null {
  if (requestKey.length !== SECRET_KEY_LEN || encrypted.length < AEAD_OVERHEAD) return null;
  try { return textDecoder.decode(xchacha20poly1305(requestKey, encrypted.subarray(0, 24), textEncoder.encode(inviteId)).decrypt(encrypted.subarray(24))).trim() || null; }
  catch { return null; }
}
function decodeInviteRecord(bytes: Uint8Array): InviteRecord | null {
  try {
    const r = msgpackDecode(bytes);
    if (!isRec(r) || typeof r.personId !== 'string' || !r.personId || typeof r.displayName !== 'string' || !r.displayName.trim()) return null;
    if ((r.role !== 'owner' && r.role !== 'editor') || !isPosNum(r.expiresAt) || !isBytesLen(r.tokenPublicKey, PUBKEY_LEN) || !isBytesLen(r.requestKey, SECRET_KEY_LEN)) return null;
    return { personId: r.personId, displayName: r.displayName, role: r.role, expiresAt: r.expiresAt, tokenPublicKey: new Uint8Array(r.tokenPublicKey), requestKey: new Uint8Array(r.requestKey) };
  } catch { return null; }
}
function decodeJoinRequestRecord(bytes: Uint8Array): JoinRequestRecord | null {
  try {
    const r = msgpackDecode(bytes);
    if (!isRec(r) || typeof r.deviceId !== 'string' || !r.deviceId || !isBytesLen(r.publicKey, PUBKEY_LEN) || !isBytesLen(r.proof, SIG_LEN)) return null;
    if (!(r.encryptedDeviceName instanceof Uint8Array) || r.encryptedDeviceName.length < AEAD_OVERHEAD) return null;
    return { deviceId: r.deviceId, publicKey: new Uint8Array(r.publicKey), encryptedDeviceName: new Uint8Array(r.encryptedDeviceName), proof: new Uint8Array(r.proof) };
  } catch { return null; }
}
function makeTempLocalStore(): LocalStore {
  const m = new Map<StoreName, Map<string, unknown>>(), b = (s: StoreName) => m.get(s) ?? m.set(s, new Map()).get(s)!;
  return {
    get: async <T>(s: StoreName, k: string) => b(s).get(k) as T | undefined, put: async <T>(s: StoreName, k: string, v: T) => void b(s).set(k, v),
    delete: async (s: StoreName, k: string) => void b(s).delete(k), deleteMany: async (s: StoreName, ks: string[]) => ks.forEach((k) => b(s).delete(k)),
    keys: async (s: StoreName) => Array.from(b(s).keys()), entries: async <T>(s: StoreName) => Array.from(b(s).entries()) as Array<[string, T]>,
  };
}
function mergeKeyRings(vaultId: string, a: KeyRing, b: KeyRing): KeyRing {
  const byEpoch = new Map<number, Uint8Array>();
  for (const r of [a, b]) for (const s of r.secrets) byEpoch.set(s.epoch, new Uint8Array(s.secret));
  return { vaultId, secrets: Array.from(byEpoch, ([epoch, secret]) => ({ epoch, secret })) };
}

class ReadableStore<T> implements ReadableObservable<T> {
  private value: T;
  private readonly listeners = new Set<(value: T) => void>();

  constructor(initial: T) {
    this.value = initial;
  }

  get(): T {
    return this.value;
  }

  set(next: T): void {
    this.value = next;
    for (const listener of Array.from(this.listeners)) listener(this.value);
  }

  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    listener(this.value);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

function memberStateChanged(
  prevState: MemberState | null,
  prevHeads: readonly string[],
  nextState: MemberState | null,
  nextHeads: readonly string[],
): boolean {
  if (prevState === null && nextState === null) return false;
  if (prevState === null || nextState === null) return true;
  if (
    prevState.genesisHash !== nextState.genesisHash ||
    prevState.epoch.n !== nextState.epoch.n ||
    prevState.epoch.entryHash !== nextState.epoch.entryHash ||
    prevHeads.length !== nextHeads.length
  ) {
    return true;
  }
  return prevHeads.some((head, idx) => head !== nextHeads[idx]);
}

function randomExact(random: Random, len: number, label: string): Uint8Array {
  const bytes = new Uint8Array(random.bytes(len));
  if (bytes.length !== len) throw new Error(`Expected ${len}-byte ${label}, got ${bytes.length}`);
  return bytes;
}

/** Core members facade (`core.members`, Item 10). */
export function createMemberService(opts: MemberServiceOptions): MemberService {
  const { vaultId, objectStore, localStore, secureStore, identity, random, clock, logger } = opts;
  const pluginVersion = opts.pluginVersion ?? DEFAULT_PLUGIN_VERSION;
  const loroVersion = opts.loroVersion ?? DEFAULT_LORO_VERSION;
  const putState: { conditionalPut?: boolean } = {};

  const memberLog =
    opts.memberLog ??
    new MemberLogStore({
      vaultId,
      objectStore,
      localStore,
      secureStore,
      recipientId: identity.deviceId,
      x25519PrivateKey: () => identity.x25519PrivateKey(),
      pluginVersion,
      loroVersion,
      clock,
      random,
      logger,
    });

  let lastKeyRingRaw: string | null | undefined;
  let cachedKeyRing: KeyRing | null = null;

  function readKeyRing(): KeyRing | null {
    const raw = secureStore.get(SECURE_KEY_RING);
    if (raw === lastKeyRingRaw) return cachedKeyRing;
    lastKeyRingRaw = raw;
    const loaded = loadKeyRing(secureStore);
    cachedKeyRing = loaded && loaded.vaultId === vaultId ? loaded : null;
    return cachedKeyRing;
  }

  const membersStore = new ReadableStore<MemberState | null>(memberLog.state());
  const joinRequestsStore = new ReadableStore<PendingJoinRequest[]>([]);
  let lastHeads: string[] = memberLog.heads();

  function syncState(nextState: MemberState | null): boolean {
    const nextHeads = memberLog.heads();
    const changed = memberStateChanged(membersStore.get(), lastHeads, nextState, nextHeads);
    if (changed) {
      lastHeads = nextHeads;
      membersStore.set(nextState);
    }
    return changed;
  }

  const makeHeader = (kind: EnvelopeHeader['kind'], encryption: EnvelopeHeader['encryption'], createdAt: number, epoch?: number): EnvelopeHeader => ({
    kind, formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion, loroVersion,
    encryption, ...(epoch !== undefined ? { epoch } : {}), vaultId, deviceId: identity.deviceId, publicKey: identity.publicKey, createdAt,
  });
  function requireQrBase(st: MemberState | null): BaseQrPayload {
    const addr = opts.bucketAddress, cred = loadBucketCredential(secureStore);
    if (!st) throw new Error('Vault member state is not loaded');
    if (!addr?.endpoint.trim() || !addr.region.trim() || !addr.bucket.trim()) throw new Error('Bucket address is not configured');
    if (!cred) throw new Error('Bucket credential is not configured');
    return { v: 1, vaultId, genesisHash: st.genesisHash, s3Endpoint: addr.endpoint.trim(), s3Region: addr.region.trim(), s3BucketName: addr.bucket.trim(), accessKeyId: cred.accessKeyId, secretAccessKey: cred.secretAccessKey };
  }
  async function loadPrunedDismissed(now: number): Promise<DismissedInvite[]> {
    const saved = await localStore.get<DismissedInvite[]>('meta', META_DISMISSED_INVITES_KEY);
    if (!Array.isArray(saved)) return [];
    const kept = saved.filter((e): e is DismissedInvite => isRec(e) && typeof e.inviteId === 'string' && e.inviteId.length > 0 && typeof e.dismissedAt === 'number' && Number.isFinite(e.dismissedAt) && now - e.dismissedAt <= INVITE_TTL_MS);
    if (kept.length !== saved.length) await localStore.put('meta', META_DISMISSED_INVITES_KEY, kept);
    return kept;
  }
  async function hasValidOwnerGrant(inviteId: string, grantOwners: readonly string[], st: MemberState): Promise<boolean> {
    for (const ownerId of grantOwners) {
      if (!st.owners.has(ownerId)) continue;
      const raw = await objectStore.get(grantKey(vaultId, inviteId, ownerId));
      try { if (raw && verifyEnvelope(decodeEnvelope(raw), { expectedKind: 'grant', expectedVaultId: vaultId, expectedDeviceId: ownerId }) === 'ok') return true; } catch { continue; }
    }
    return false;
  }
  async function loadVerifiedRequest(inviteId: string, st: MemberState, ring: KeyRing, now: number): Promise<VerifiedJoinRequest | null> {
    if (!INVITE_ID_RE.test(inviteId)) return null;
    const invRaw = await objectStore.get(inviteKey(vaultId, inviteId)), reqRaw = invRaw ? await objectStore.get(joinRequestKey(vaultId, inviteId)) : null;
    if (!invRaw || !reqRaw) return null;
    try {
      const invDec = decodeEnvelope(invRaw);
      if (verifyEnvelope(invDec, { expectedKind: 'invite', expectedVaultId: vaultId }) !== 'ok' || !st.owners.has(invDec.header.deviceId) || invDec.header.epoch === undefined) return null;
      const openedInv = openPayload(ring, invDec.header.epoch, invDec.payload, invDec.headerBytes);
      const invite = openedInv.ok ? decodeInviteRecord(openedInv.plaintext) : null;
      if (!invite || now >= invite.expiresAt) return null;
      const reqDec = decodeEnvelope(reqRaw);
      if (verifyEnvelope(reqDec, { expectedKind: 'join-request', expectedVaultId: vaultId }) !== 'ok') return null;
      const req = decodeJoinRequestRecord(reqDec.payload);
      if (!req || req.deviceId !== reqDec.header.deviceId || !bytesEq(req.publicKey, reqDec.header.publicKey)) return null;
      if (!ed25519.verify(req.proof, inviteProofMessage(req.publicKey, inviteId), invite.tokenPublicKey)) return null;
      const deviceName = openDeviceName(invite.requestKey, req.encryptedDeviceName, inviteId);
      if (!deviceName) return null;
      return { publicKey: req.publicKey, request: { inviteId, personId: invite.personId, displayName: invite.displayName, role: invite.role, deviceId: req.deviceId, deviceName, fingerprint: formatFingerprint(req.deviceId), expiresAt: invite.expiresAt } };
    } catch { return null; }
  }
  async function refreshJoinRequests(): Promise<PendingJoinRequest[]> {
    const st = membersStore.get(), ring = readKeyRing();
    if (!st || !st.owners.has(identity.deviceId) || !ring) { joinRequestsStore.set([]); return []; }
    const now = clock.now(), dismissed = new Set((await loadPrunedDismissed(now)).map((e) => e.inviteId)), base = `${vaultId}/join-requests/`;
    const byInvite = new Map<string, { hasInvite: boolean; hasRequest: boolean; grantOwners: string[] }>();
    for (const key of await listAllKeys(objectStore, base)) {
      const p = key.startsWith(base) ? key.slice(base.length).split('/') : [];
      if (!p[0]) continue;
      const info = byInvite.get(p[0]) ?? byInvite.set(p[0], { hasInvite: false, hasRequest: false, grantOwners: [] }).get(p[0])!;
      if (p.length === 2 && p[1] === 'invite') info.hasInvite = true;
      else if (p.length === 2 && p[1] === 'request') info.hasRequest = true;
      else if (p.length === 3 && p[1] === 'grant' && p[2]) info.grantOwners.push(p[2]);
    }
    const requests: PendingJoinRequest[] = [];
    for (const [inviteId, info] of byInvite) {
      if (!info.hasInvite || !info.hasRequest || dismissed.has(inviteId) || await hasValidOwnerGrant(inviteId, info.grantOwners, st)) continue;
      const v = await loadVerifiedRequest(inviteId, st, ring, now);
      if (v) requests.push(v.request);
    }
    requests.sort((a, b) => a.expiresAt - b.expiresAt || compareLex(a.inviteId, b.inviteId));
    joinRequestsStore.set(requests);
    return requests;
  }
  async function pendingJoinStatus(): Promise<PendingJoinState | null> {
    const r = await localStore.get<PendingJoinState>('meta', META_PENDING_JOIN_KEY);
    if (!isRec(r) || r.vaultId !== vaultId || !isPosNum(r.expiresAt) || typeof r.createdAt !== 'number') return null;
    if (typeof r.inviteId !== 'string' || !r.inviteId || typeof r.genesisHash !== 'string' || !r.genesisHash || typeof r.deviceId !== 'string' || !r.deviceId || typeof r.deviceName !== 'string' || !r.deviceName || typeof r.fingerprint !== 'string' || !r.fingerprint) return null;
    return { vaultId: r.vaultId, inviteId: r.inviteId, genesisHash: r.genesisHash, deviceId: r.deviceId, deviceName: r.deviceName, fingerprint: r.fingerprint, expiresAt: r.expiresAt, createdAt: r.createdAt };
  }
  async function rotateEpoch(st: MemberState, ring: KeyRing, override?: { parents?: readonly ParentRef[]; skipCache?: boolean }): Promise<MemberState> {
    const nextEpoch = st.epoch.n + 1, nextSecret = randomExact(random, SECRET_KEY_LEN, 'epoch secret');
    const nextRing: KeyRing = {
      vaultId,
      secrets: [...ring.secrets.filter((s) => s.epoch !== nextEpoch).map((s) => ({ epoch: s.epoch, secret: new Uint8Array(s.secret) })), { epoch: nextEpoch, secret: nextSecret }],
    };
    const recipients = Array.from(st.activeDevices).sort(compareLex)
      .map((id) => st.knownDevices.get(id)).filter((d): d is NonNullable<typeof d> => d !== undefined)
      .map((d) => ({ deviceId: d.deviceId, publicKey: d.publicKey }));
    const epochOp = await createEpoch(objectStore, identity, vaultId, nextEpoch, nextRing.secrets, recipients, st.recoveryPublicKey, { pluginVersion, loroVersion, createdAt: clock.now(), random });
    const appended = await memberLog.append(epochOp, { signer: identity, keyRing: nextRing, epoch: nextEpoch, ...(override?.parents ? { parents: override.parents } : {}), createdAt: clock.now() });
    if (!override?.skipCache) { cacheKeyRing(secureStore, nextRing); readKeyRing(); }
    syncState(appended.state);
    await opts.onHeartbeat?.();
    return appended.state;
  }

  return {
    members$: membersStore,
    joinRequests$: joinRequestsStore,

    async createVault(createOpts: CreateVaultOptions): Promise<{ genesisHash: string }> {
      if (!vaultId) throw new RangeError('vaultId is required to create a vault');
      const displayName = createOpts.displayName.trim();
      const deviceName = createOpts.deviceName.trim();
      if (!displayName) throw new RangeError('displayName is required');
      if (!deviceName) throw new RangeError('deviceName is required');
      const { recoveryPublicKey } = createOpts;
      if (recoveryPublicKey !== undefined && recoveryPublicKey.length !== PUBKEY_LEN) {
        throw new RangeError(`Expected ${PUBKEY_LEN}-byte recoveryPublicKey, got ${recoveryPublicKey.length}`);
      }

      await memberLog.load(readKeyRing() ?? undefined);
      if (memberLog.getGenesisHash() !== null) {
        throw new Error('Cannot create vault: genesisHash is already pinned');
      }
      const vJsonKey = vaultJsonKey(vaultId);
      if (await objectStore.head(vJsonKey)) {
        throw new Error(`Vault already exists in bucket: ${vaultId}`);
      }

      const createdAt = clock.now();
      const secret1 = randomExact(random, SECRET_KEY_LEN, 'epoch secret');
      const personId = base32Encode(randomExact(random, PERSON_ID_BYTES, 'personId seed'));
      const keyRing: KeyRing = { vaultId, secrets: [{ epoch: 1, secret: secret1 }] };
      const person: Person = { personId, displayName, role: 'owner' };
      const device: Device = {
        deviceId: identity.deviceId,
        publicKey: new Uint8Array(identity.publicKey),
        deviceName,
      };

      await createEpoch(
        objectStore, identity, vaultId, 1, keyRing.secrets,
        [{ deviceId: identity.deviceId, publicKey: identity.publicKey }],
        recoveryPublicKey, { pluginVersion, loroVersion, createdAt, random },
      );

      const genesisOp: MemberOp = {
        type: 'genesis', vaultId, person, device,
        ...(recoveryPublicKey ? { recoveryPublicKey: new Uint8Array(recoveryPublicKey) } : {}),
      };
      const appended = await memberLog.append(genesisOp, {
        signer: identity, keyRing, epoch: 1, createdAt,
      });

      const vaultJson: VaultMetadataJson = {
        formatVersion: FORMAT_VERSION, vaultId, createdAt, genesisHash: appended.hash,
      };
      const putRes = await putCreateOnly(
        objectStore, localStore, vJsonKey,
        textEncoder.encode(JSON.stringify(vaultJson, null, 2)),
        { logger, state: putState },
      );
      if (putRes === 'exists') throw new Error(`Vault already exists in bucket: ${vaultId}`);

      cacheKeyRing(secureStore, keyRing);
      readKeyRing();
      lastHeads = memberLog.heads();
      membersStore.set(appended.state);
      return { genesisHash: appended.hash };
    },

    async load(): Promise<MemberState | null> {
      const nextState = await memberLog.load(readKeyRing() ?? undefined);
      syncState(nextState);
      return nextState;
    },

    state: () => membersStore.get(),
    getKeyRing: () => readKeyRing(),

    async refreshMemberLog(): Promise<MemberRefreshResult> {
      let res = await memberLog.refresh();
      if (res.keyRingUpdated && res.invalid.some((i) => i.reason === 'bad-auth' || i.reason === 'missing-parent' || i.reason === 'no-key')) {
        res = await memberLog.refresh();
      }
      readKeyRing();
      const changed = syncState(res.state);
      return {
        state: res.state,
        changed,
        invalid: res.invalid.map(({ hash, reason }) => ({ hash, reason })),
      };
    },

    heads: () => memberLog.heads(),
    missingHeads: (heads: readonly string[]) => memberLog.missing(heads),

    async createInvite(inviteOpts: CreateInviteOptions): Promise<CreateInviteResult> {
      const st = membersStore.get();
      if (!st || !st.owners.has(identity.deviceId)) throw new Error('Only an owner can create invites');
      const secret = readKeyRing()?.secrets.find((s) => s.epoch === st.epoch.n)?.secret;
      if (!secret) throw new Error(`Key ring missing secret for epoch ${st.epoch.n}`);
      const base = requireQrBase(st), displayName = inviteOpts.displayName.trim();
      if (!displayName) throw new RangeError('displayName is required');
      if (inviteOpts.role !== 'owner' && inviteOpts.role !== 'editor') throw new RangeError(`Invalid member role: ${String(inviteOpts.role)}`);
      const personId = inviteOpts.personId !== undefined ? inviteOpts.personId.trim() : base32Encode(randomExact(random, PERSON_ID_BYTES, 'personId seed'));
      if (!personId) throw new RangeError('personId must not be empty');
      const inviteId = base32Encode(randomExact(random, PERSON_ID_BYTES, 'inviteId'));
      const token = randomExact(random, SECRET_KEY_LEN, 'invite token'), requestKey = randomExact(random, SECRET_KEY_LEN, 'requestKey');
      const createdAt = clock.now(), expiresAt = createdAt + INVITE_TTL_MS;
      const plaintext = msgpackEncode({ personId, displayName, role: inviteOpts.role, expiresAt, tokenPublicKey: ed25519.getPublicKey(token), requestKey } satisfies InviteRecord);
      const key = dataKey(vaultId, st.epoch.n, secret);
      const bytes = encodeEnvelope(makeHeader('invite', 'data-key', createdAt, st.epoch.n), (raw) => sealPayload(key, plaintext, raw, random), (b) => identity.sign(b));
      if ((await putCreateOnly(objectStore, localStore, inviteKey(vaultId, inviteId), bytes, { logger, state: putState })) === 'exists') throw new Error(`Invite already exists: ${inviteId}`);
      return { qrPayload: encodeQrPayload({ ...base, type: 'invite', inviteId, token, requestKey, expiresAt }), inviteId, expiresAt };
    },
    refreshJoinRequests,
    async approve(inviteId: string): Promise<void> {
      const st = membersStore.get(), ring = readKeyRing();
      if (!st || !st.owners.has(identity.deviceId)) throw new Error('Only an owner can approve join requests');
      if (!ring) throw new Error('Key ring is not available');
      const v = await loadVerifiedRequest(inviteId, st, ring, clock.now());
      if (!v) throw new Error('Join request is invalid or expired');
      const r = v.request;
      const appended = await memberLog.append(
        { type: 'add', person: { personId: r.personId, displayName: r.displayName, role: r.role }, device: { deviceId: r.deviceId, publicKey: v.publicKey, deviceName: r.deviceName } },
        { signer: identity, keyRing: ring, epoch: st.epoch.n, createdAt: clock.now() },
      );
      syncState(appended.state);
      await opts.onHeartbeat?.();
      const sealed = seal(v.publicKey, encodeKeyRing(ring), sealAad(vaultId, r.deviceId, 'grant'), random);
      await objectStore.put(grantKey(vaultId, inviteId, identity.deviceId), encodeEnvelope(makeHeader('grant', 'sealed', clock.now()), sealed, (b) => identity.sign(b)));
      await refreshJoinRequests();
    },
    async reject(inviteId: string): Promise<void> {
      const now = clock.now(), kept = (await loadPrunedDismissed(now)).filter((e) => e.inviteId !== inviteId);
      kept.push({ inviteId, dismissedAt: now });
      await localStore.put('meta', META_DISMISSED_INVITES_KEY, kept);
      joinRequestsStore.set(joinRequestsStore.get().filter((r) => r.inviteId !== inviteId));
    },
    relinkCode(): string {
      const st = membersStore.get();
      if (!st || !st.activeDevices.has(identity.deviceId)) throw new Error('Only an active member can generate a re-link code');
      return encodeQrPayload({ ...requireQrBase(st), type: 'relink' });
    },
    async submitJoinRequest(qrPayload: string, deviceName: string): Promise<SubmitJoinRequestResult> {
      const trimmedName = deviceName.trim();
      if (!trimmedName) throw new RangeError('deviceName is required');
      const decoded = decodeQrPayload(qrPayload);
      if (decoded.type !== 'invite') throw new Error('Expected an invite QR code');
      if (decoded.vaultId !== vaultId) throw new Error('Invite QR does not match this vault');
      const now = clock.now();
      if (now >= decoded.expiresAt) throw new Error('This invite has expired');
      const existingGenesis = await localStore.get<string>('meta', META_GENESIS_HASH_KEY);
      if (typeof existingGenesis === 'string' && existingGenesis.length > 0 && existingGenesis !== decoded.genesisHash) throw new Error('genesisHash is already pinned');
      const encryptedDeviceName = sealPayload(decoded.requestKey, textEncoder.encode(trimmedName), textEncoder.encode(decoded.inviteId), random);
      const proof = ed25519.sign(inviteProofMessage(identity.publicKey, decoded.inviteId), decoded.token);
      const reqPayload = msgpackEncode({ deviceId: identity.deviceId, publicKey: new Uint8Array(identity.publicKey), encryptedDeviceName, proof } satisfies JoinRequestRecord);
      const reqBytes = encodeEnvelope(makeHeader('join-request', 'none', now), reqPayload, (b) => identity.sign(b));
      let putRes: 'created' | 'exists';
      try { putRes = await putCreateOnly(objectStore, localStore, joinRequestKey(vaultId, decoded.inviteId), reqBytes, { logger, state: putState }); }
      catch (err) { if (err instanceof ObjectStoreError && err.status === 412) throw new Error('This invite was already used'); throw err; }
      if (putRes === 'exists') throw new Error('This invite was already used');
      if (memberLog.getGenesisHash() === null || memberLog.getGenesisHash() === decoded.genesisHash) await memberLog.pinGenesisHash(decoded.genesisHash);
      else await localStore.put('meta', META_GENESIS_HASH_KEY, decoded.genesisHash);
      const fingerprint = identity.fingerprint();
      await localStore.put('meta', META_PENDING_JOIN_KEY, { vaultId, inviteId: decoded.inviteId, genesisHash: decoded.genesisHash, deviceId: identity.deviceId, deviceName: trimmedName, fingerprint, expiresAt: decoded.expiresAt, createdAt: now } satisfies PendingJoinState);
      return { inviteId: decoded.inviteId, fingerprint, expiresAt: decoded.expiresAt };
    },
    async checkGrantOnce(): Promise<GrantCheckStatus> {
      const pending = await pendingJoinStatus();
      if (!pending) return membersStore.get()?.activeDevices.has(identity.deviceId) ? 'approved' : 'pending';
      if (clock.now() >= pending.expiresAt) return 'expired';
      const pinned = await localStore.get<string>('meta', META_GENESIS_HASH_KEY);
      if (typeof pinned === 'string' && pinned.length > 0 && pinned !== pending.genesisHash) return 'pending';
      const grantPrefix = `${vaultId}/join-requests/${pending.inviteId}/grant/`, grantAad = sealAad(vaultId, identity.deviceId, 'grant');
      for (const gKey of await listAllKeys(objectStore, grantPrefix)) {
        const ownerDeviceId = gKey.slice(grantPrefix.length), raw = ownerDeviceId && !ownerDeviceId.includes('/') ? await objectStore.get(gKey) : null;
        if (!raw) continue;
        let candidateRing: KeyRing | null = null;
        try {
          const dec = decodeEnvelope(raw);
          if (verifyEnvelope(dec, { expectedKind: 'grant', expectedVaultId: vaultId, expectedDeviceId: ownerDeviceId }) !== 'ok') continue;
          const opened = open(identity.x25519PrivateKey(), dec.payload, grantAad);
          candidateRing = opened ? decodeKeyRing(opened) : null;
        } catch { continue; }
        if (!candidateRing || candidateRing.vaultId !== vaultId) continue;
        const probe = new MemberLogStore({ vaultId, objectStore, localStore: makeTempLocalStore(), secureStore: NOOP_SECURE_STORE, pluginVersion, loroVersion, clock, random, logger });
        await probe.pinGenesisHash(pending.genesisHash);
        let probed = await probe.refresh({ candidateKeyRing: candidateRing, recipientId: '' }), finalRing = candidateRing;
        if (probed.invalid.some((i) => i.reason === 'no-key')) {
          const latest = await fetchLatestKeyRing(objectStore, vaultId, identity.deviceId, identity.x25519PrivateKey());
          if (latest) {
            const merged = mergeKeyRings(vaultId, candidateRing, latest.keyRing), reprobed = await probe.refresh({ candidateKeyRing: merged, recipientId: '' });
            if (reprobed.state?.owners.has(latest.signerDeviceId)) { probed = reprobed; finalRing = merged; }
          }
        }
        if (!probed.state || probed.state.genesisHash !== pending.genesisHash || !probed.state.owners.has(ownerDeviceId) || !probed.state.activeDevices.has(identity.deviceId)) continue;
        cacheKeyRing(secureStore, finalRing);
        readKeyRing();
        if (memberLog.getGenesisHash() === null) await memberLog.pinGenesisHash(pending.genesisHash);
        await memberLog.refresh();
        await localStore.delete('meta', META_PENDING_JOIN_KEY);
        syncState(memberLog.state());
        return 'approved';
      }
      return 'pending';
    },
    pendingJoinStatus,
    async cancelPendingJoin(): Promise<void> {
      await localStore.delete('meta', META_PENDING_JOIN_KEY);
      await localStore.delete('meta', META_GENESIS_HASH_KEY);
      secureStore.delete(SECURE_KEY_BUCKET_CREDENTIAL);
    },
    async removeMember(target: RemoveTarget): Promise<void> {
      const st = membersStore.get(), ring = readKeyRing();
      if (!st || !st.owners.has(identity.deviceId)) throw new Error('Only an owner can remove members');
      if (!ring || !ring.secrets.some((s) => s.epoch === st.epoch.n)) throw new Error('Key ring is not available');
      const hasDev = 'deviceId' in target && typeof target.deviceId === 'string';
      const hasPer = 'personId' in target && typeof target.personId === 'string';
      if (hasDev === hasPer) throw new RangeError('Removal target must specify either deviceId or personId');
      let normalized: RemoveTarget, targetedIds: string[];
      if (hasDev) {
        const deviceId = (target as { deviceId: string }).deviceId.trim();
        if (!deviceId) throw new RangeError('deviceId is required');
        if (!st.activeDevices.has(deviceId)) throw new Error(`Device is not an active member: ${deviceId}`);
        normalized = { deviceId }; targetedIds = [deviceId];
      } else {
        const personId = (target as { personId: string }).personId.trim();
        if (!personId) throw new RangeError('personId is required');
        targetedIds = Array.from(st.activeDevices).filter((id) => st.knownDevices.get(id)?.personId === personId).sort(compareLex);
        if (targetedIds.length === 0) throw new Error(`Person has no active devices: ${personId}`);
        normalized = { personId };
      }
      const targetedSet = new Set(targetedIds);
      if (Array.from(st.owners).every((id) => targetedSet.has(id)) && !st.recoveryPublicKey) {
        throw new Error('Cannot remove the last owner device without a recovery key');
      }
      const cutoffs: Record<string, number> = {};
      for (const devId of targetedIds) {
        let maxSeq = 0;
        for (const key of await listAllKeys(objectStore, `${vaultId}/updates/${devId}/`)) {
          try { const seq = parseSeq(key); if (seq > maxSeq) maxSeq = seq; } catch { continue; }
        }
        cutoffs[devId] = maxSeq;
      }
      const prevHeads = memberLog.headRefs(), selfRemoved = targetedSet.has(identity.deviceId);
      const removed = await memberLog.append({ type: 'remove', target: normalized, cutoffs }, { signer: identity, keyRing: ring, epoch: st.epoch.n, createdAt: clock.now() });
      try { await rotateEpoch(removed.state, ring, selfRemoved ? { parents: prevHeads, skipCache: true } : undefined); }
      catch (err) { syncState(memberLog.state()); throw err; }
    },
    async reepochIfNeeded(): Promise<void> {
      const st = membersStore.get();
      if (!st || !st.owners.has(identity.deviceId) || !needsNewEpoch(st)) return;
      const ring = readKeyRing();
      if (!ring) throw new Error('Key ring is not available');
      await rotateEpoch(st, ring);
    },
    async recoverOwner(recoverOpts: RecoverOwnerOptions): Promise<void> {
      const displayName = recoverOpts.displayName.trim(), deviceName = recoverOpts.deviceName.trim();
      if (!displayName) throw new RangeError('displayName is required');
      if (!deviceName) throw new RangeError('deviceName is required');
      const parsed = parseRecoveryCode(recoverOpts.code);
      if (!parsed) throw new Error('Invalid recovery code');
      const pinnedGenesis = memberLog.getGenesisHash() ?? (await localStore.get<string>('meta', META_GENESIS_HASH_KEY));
      if (typeof pinnedGenesis !== 'string' || !pinnedGenesis) throw new Error('Cannot recover owner access: genesisHash is not pinned');
      const fetched = await fetchLatestKeyRing(objectStore, vaultId, RECOVERY_RECIPIENT_ID, ed25519.utils.toMontgomerySecret(parsed.seed));
      if (!fetched) throw new Error('No valid recovery key ring found in bucket');
      const probe = new MemberLogStore({ vaultId, objectStore, localStore: makeTempLocalStore(), secureStore: NOOP_SECURE_STORE, pluginVersion, loroVersion, clock, random, logger });
      await probe.pinGenesisHash(pinnedGenesis);
      const st = (await probe.refresh({ candidateKeyRing: fetched.keyRing, recipientId: '' })).state;
      if (!st || st.genesisHash !== pinnedGenesis || !st.owners.has(fetched.signerDeviceId)) {
        throw new Error('Recovery key ring signer is not a verified vault owner');
      }
      if (!st.recoveryPublicKey || !bytesEq(st.recoveryPublicKey, parsed.publicKey)) throw new Error('Recovery code does not match this vault');
      cacheKeyRing(secureStore, fetched.keyRing);
      readKeyRing();
      if (memberLog.getGenesisHash() === null) await memberLog.pinGenesisHash(pinnedGenesis);
      await memberLog.refresh();
      const recoverySigner: EnvelopeSigner = { deviceId: deriveDeviceId(parsed.publicKey), publicKey: parsed.publicKey, sign: (b) => ed25519.sign(b, parsed.seed) };
      const currentEpoch = memberLog.state()?.epoch.n ?? st.epoch.n;
      const personId = base32Encode(randomExact(random, PERSON_ID_BYTES, 'personId seed'));
      const appended = await memberLog.append(
        { type: 'add', person: { personId, displayName, role: 'owner' }, device: { deviceId: identity.deviceId, publicKey: new Uint8Array(identity.publicKey), deviceName } },
        { signer: recoverySigner, keyRing: fetched.keyRing, epoch: currentEpoch, createdAt: clock.now() },
      );
      const sealedSelf = seal(identity.publicKey, encodeKeyRing(fetched.keyRing), sealAad(vaultId, identity.deviceId, 'key-ring'), random);
      await objectStore.put(secretKeyRingKey(vaultId, currentEpoch, identity.deviceId), encodeEnvelope(makeHeader('sealed-key', 'sealed', clock.now()), sealedSelf, (b) => identity.sign(b)));
      syncState(appended.state);
      await opts.onHeartbeat?.();
    },
  };
}
