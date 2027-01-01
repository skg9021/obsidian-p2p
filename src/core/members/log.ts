import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';
import { sha256 } from '@noble/hashes/sha256';
import { randomBytes } from '@noble/hashes/utils';
import { Clock, LocalStore, Logger, ObjectStore, Random, SecureStore } from '../ports';
import { deriveMainPeer } from '../sync/device-identity';
import { DecodedEnvelope, EnvelopeHeader, FORMAT_VERSION, MIN_READER_VERSION, base32Encode, decodeEnvelope, deriveDeviceId, encodeEnvelope, memberLogKey, verifyEnvelope } from '../sync/envelope';
import { compareLex, listAllKeys, putCreateOnly } from '../sync/store-utils';
import { EnvelopeSigner, KeyRing, cacheKeyRing, dataKey, fetchLatestKeyRing, loadKeyRing, openPayload, sealPayload } from './crypto';

export const META_GENESIS_HASH_KEY = 'genesisHash';
export const META_MEMBER_LOG_KEY = 'memberLog';
const NONCE_LEN = 16, PUBKEY_LEN = 32, KEY_RE = /^(\d{12})-([a-z2-7]{16})$/;

export type MemberRole = 'owner' | 'editor';
export interface Person { personId: string; displayName: string; role: MemberRole; }
export interface Device { deviceId: string; publicKey: Uint8Array; deviceName: string; }
export type RemoveTarget = { deviceId: string } | { personId: string };
export type MemberOp =
  | { type: 'genesis'; vaultId: string; person: Person; device: Device; recoveryPublicKey?: Uint8Array }
  | { type: 'add'; person: Person; device: Device }
  | { type: 'remove'; target: RemoveTarget; cutoffs: Record<string, number> }
  | { type: 'secret-epoch'; epoch: number; recipients: string[] };
export interface MemberEntry { seq: number; parents: string[]; nonce: Uint8Array; op: MemberOp; }
export interface ParentRef { hash: string; seq: number; }
export interface KnownDevice extends Device { personId: string; }
export interface RemovalRecord { cutoff: number; removalEpoch: number; }
export interface EpochState { n: number; recipients: readonly string[]; entryHash: string; }
export interface MemberState {
  genesisHash: string; persons: ReadonlyMap<string, Person>; knownDevices: ReadonlyMap<string, KnownDevice>;
  activeDevices: ReadonlySet<string>; owners: ReadonlySet<string>;
  removed: Readonly<Record<string, RemovalRecord>>; recoveryPublicKey?: Uint8Array; epoch: EpochState;
}
export interface DecodedMemberLogEntry { hash: string; entry: MemberEntry; signerDeviceId: string; signerPublicKey: Uint8Array; envelopeEpoch: number; }
export interface FoldResult { state: MemberState; invalid: Array<{ hash: string; reason: string }>; }
export interface StoredMemberLogEntry { key: string; hash: string; bytes: Uint8Array; }
export interface MemberLogStoreOptions {
  vaultId: string; objectStore: ObjectStore; localStore: LocalStore; secureStore: SecureStore;
  recipientId?: string; x25519PrivateKey?: () => Uint8Array; pluginVersion?: string; loroVersion?: string; clock?: Clock; random?: Random; logger?: Logger;
}
export interface RefreshMemberLogOptions { candidateKeyRing?: KeyRing; candidateSignerDeviceId?: string; recipientId?: string; x25519PrivateKey?: Uint8Array; }
export interface MemberLogRefreshResult { state: MemberState | null; added: number; keyRingUpdated: boolean; remoteKeys: string[]; invalid: Array<{ key?: string; hash: string; reason: string }>; }
export interface AppendMemberOpOptions { signer: EnvelopeSigner; keyRing?: KeyRing; epoch?: number; parents?: readonly ParentRef[]; createdAt?: number; }

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const bytesToHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const bytesEq = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const parseMemberKey = (vaultId: string, key: string): { seq: number; hash16: string } | null => {
  const p = `${vaultId}/members/log/`, m = key.startsWith(p) ? KEY_RE.exec(key.slice(p.length)) : null;
  return m ? { seq: Number.parseInt(m[1], 10), hash16: m[2] } : null;
};
const decPerson = (v: unknown): Person | null =>
  isRec(v) && typeof v.personId === 'string' && v.personId && typeof v.displayName === 'string' && (v.role === 'owner' || v.role === 'editor')
    ? { personId: v.personId, displayName: v.displayName, role: v.role } : null;
const decDevice = (v: unknown): Device | null =>
  isRec(v) && typeof v.deviceId === 'string' && v.deviceId && typeof v.deviceName === 'string' && v.publicKey instanceof Uint8Array && v.publicKey.length === PUBKEY_LEN
    ? { deviceId: v.deviceId, publicKey: new Uint8Array(v.publicKey), deviceName: v.deviceName } : null;

export function decodeMemberEntry(bytes: Uint8Array): MemberEntry | null {
  try {
    const raw = msgpackDecode(bytes);
    if (!isRec(raw) || !isNonNegInt(raw.seq) || !Array.isArray(raw.parents) || !raw.parents.every((p): p is string => typeof p === 'string')) return null;
    if (!(raw.nonce instanceof Uint8Array) || raw.nonce.length !== NONCE_LEN || !isRec(raw.op)) return null;
    const o = raw.op;
    let op: MemberOp | null = null;
    if (o.type === 'genesis' || o.type === 'add') {
      const person = decPerson(o.person), device = decDevice(o.device), rec = o.recoveryPublicKey instanceof Uint8Array && o.recoveryPublicKey.length === PUBKEY_LEN ? new Uint8Array(o.recoveryPublicKey) : undefined;
      if (person && device && o.type === 'add') op = { type: 'add', person, device };
      else if (person && device && typeof o.vaultId === 'string' && o.vaultId && (o.recoveryPublicKey === undefined || rec !== undefined)) {
        op = { type: 'genesis', vaultId: o.vaultId, person, device, ...(rec ? { recoveryPublicKey: rec } : {}) };
      }
    } else if (o.type === 'remove' && isRec(o.target) && isRec(o.cutoffs)) {
      const dev = typeof o.target.deviceId === 'string' && o.target.deviceId ? o.target.deviceId : null;
      const per = typeof o.target.personId === 'string' && o.target.personId ? o.target.personId : null;
      const cutoffs: Record<string, number> = {};
      if ((dev !== null) !== (per !== null) && Object.entries(o.cutoffs).every(([k, v]) => isNonNegInt(v) && ((cutoffs[k] = v) >= 0))) {
        op = { type: 'remove', target: dev ? { deviceId: dev } : { personId: per as string }, cutoffs };
      }
    } else if (o.type === 'secret-epoch' && isNonNegInt(o.epoch) && o.epoch >= 1 && Array.isArray(o.recipients) && o.recipients.every((r): r is string => typeof r === 'string' && r.length > 0)) {
      op = { type: 'secret-epoch', epoch: o.epoch, recipients: [...o.recipients] };
    }
    return op ? { seq: raw.seq, parents: [...raw.parents], nonce: new Uint8Array(raw.nonce), op } : null;
  } catch { return null; }
}

export function encodeEntry(
  op: MemberOp, parents: readonly ParentRef[], signer: EnvelopeSigner, keyRing: KeyRing,
  epoch: number, vaultId: string, pluginVersion: string, loroVersion: string, createdAt: number, random?: Random,
): { key: string; bytes: Uint8Array; hash: string } {
  if (keyRing.vaultId !== vaultId) throw new RangeError('keyRing.vaultId does not match vaultId');
  const secret = keyRing.secrets.find((s) => s.epoch === epoch)?.secret;
  if (!secret) throw new Error(`Missing keyRing secret for epoch ${epoch}`);
  const seq = op.type === 'genesis' ? 0 : 1 + Math.max(...parents.map((p) => p.seq));
  if (op.type === 'genesis' ? (parents.length !== 0 || op.vaultId !== vaultId) : (parents.length === 0 || !isNonNegInt(seq))) throw new RangeError('Invalid entry parents/seq');
  const nonce = random ? new Uint8Array(random.bytes(NONCE_LEN)) : randomBytes(NONCE_LEN);
  if (nonce.length !== NONCE_LEN) throw new RangeError(`Expected ${NONCE_LEN}-byte nonce`);
  const plaintext = msgpackEncode({ seq, parents: parents.map((p) => p.hash), nonce, op } satisfies MemberEntry, { ignoreUndefined: true });
  const header: EnvelopeHeader = { kind: 'member', formatVersion: FORMAT_VERSION, minReaderVersion: MIN_READER_VERSION, pluginVersion, loroVersion, encryption: 'data-key', epoch, vaultId, deviceId: signer.deviceId, publicKey: signer.publicKey, seq, createdAt };
  const key = dataKey(vaultId, epoch, secret);
  const bytes = encodeEnvelope(header, (raw) => sealPayload(key, plaintext, raw, random), (b) => signer.sign(b));
  const digest = sha256(bytes);
  return { key: memberLogKey(vaultId, seq, base32Encode(digest).slice(0, 16)), bytes, hash: bytesToHex(digest) };
}

function foldInternal(entries: readonly DecodedMemberLogEntry[], genesisHash: string): FoldResult & { heads: ParentRef[] } {
  const sorted = Array.from(new Map(entries.map((e) => [e.hash, e])).values()).sort((a, b) => a.entry.seq - b.entry.seq || compareLex(a.hash, b.hash));
  const valid: DecodedMemberLogEntry[] = [], validByHash = new Map<string, DecodedMemberLogEntry>(), ancByHash = new Map<string, Set<string>>(), memo = new Map<string, MemberState>(), invalid: Array<{ hash: string; reason: string }> = [];
  const foldSubset = (included: ReadonlySet<string>): MemberState => {
    const persons = new Map<string, Person>(), knownDevices = new Map<string, KnownDevice>(), superseded = new Map<string, Set<string>>(), removes: DecodedMemberLogEntry[] = [];
    let recoveryPublicKey: Uint8Array | undefined, epoch: EpochState = { n: 0, recipients: [], entryHash: '' };
    const recordAdd = (dev: Device, person: Person, hash: string): void => {
      persons.set(person.personId, person); knownDevices.set(dev.deviceId, { ...dev, personId: person.personId });
      const set = superseded.get(dev.deviceId) ?? new Set<string>(); superseded.set(dev.deviceId, set);
      for (const a of ancByHash.get(hash) ?? []) set.add(a);
    };
    for (const item of valid) {
      if (!included.has(item.hash)) continue;
      const { op } = item.entry;
      if (op.type === 'genesis') {
        recordAdd(op.device, op.person, item.hash);
        recoveryPublicKey = op.recoveryPublicKey ? new Uint8Array(op.recoveryPublicKey) : undefined;
        epoch = { n: 1, recipients: [op.device.deviceId], entryHash: item.hash };
      } else if (op.type === 'add') recordAdd(op.device, op.person, item.hash);
      else if (op.type === 'remove') removes.push(item);
      else if (op.epoch > epoch.n || (op.epoch === epoch.n && compareLex(item.hash, epoch.entryHash) < 0)) {
        epoch = { n: op.epoch, recipients: Array.from(new Set(op.recipients)), entryHash: item.hash };
      }
    }
    const activeDevices = new Set<string>(), owners = new Set<string>(), removed: Record<string, RemovalRecord> = {};
    for (const [deviceId, dev] of knownDevices) {
      const sup = superseded.get(deviceId);
      let maxCutoff = -1, maxEpoch = -1;
      for (const r of removes) {
        if (sup?.has(r.hash) || r.entry.op.type !== 'remove') continue;
        const { target, cutoffs } = r.entry.op;
        if ('deviceId' in target ? target.deviceId !== deviceId : target.personId !== dev.personId) continue;
        maxCutoff = Math.max(maxCutoff, isNonNegInt(cutoffs[deviceId]) ? cutoffs[deviceId] : 0); maxEpoch = Math.max(maxEpoch, r.envelopeEpoch);
      }
      if (maxCutoff >= 0) removed[deviceId] = { cutoff: maxCutoff, removalEpoch: maxEpoch };
      else { activeDevices.add(deviceId); if (persons.get(dev.personId)?.role === 'owner') owners.add(deviceId); }
    }
    return { genesisHash, persons, knownDevices, activeDevices, owners, removed, ...(recoveryPublicKey ? { recoveryPublicKey } : {}), epoch };
  };
  for (const item of sorted) {
    const { seq, parents, op } = item.entry;
    if (op.type === 'genesis' || seq === 0) {
      const okDev = op.type === 'genesis' && op.device.publicKey.length === PUBKEY_LEN && op.device.deviceId === deriveDeviceId(op.device.publicKey) &&
        item.signerDeviceId === op.device.deviceId && bytesEq(item.signerPublicKey, op.device.publicKey) && (!op.recoveryPublicKey || op.recoveryPublicKey.length === PUBKEY_LEN);
      const err = op.type !== 'genesis' || seq !== 0 || parents.length !== 0 ? 'invalid-genesis'
        : item.hash !== genesisHash ? 'genesis-hash-mismatch' : !okDev || op.person.role !== 'owner' ? 'invalid-genesis-signer' : null;
      if (err) invalid.push({ hash: item.hash, reason: err });
      else { valid.push(item); validByHash.set(item.hash, item); ancByHash.set(item.hash, new Set()); }
      continue;
    }
    const uniqP = Array.from(new Set(parents)).sort(compareLex), pEntries = uniqP.map((p) => validByHash.get(p));
    const preErr = uniqP.length === 0 || pEntries.some((p) => !p) ? 'missing-parent'
      : seq !== Math.max(...pEntries.map((p) => (p as DecodedMemberLogEntry).entry.seq)) + 1 ? 'invalid-seq'
      : op.type === 'add' && (op.device.publicKey.length !== PUBKEY_LEN || op.device.deviceId !== deriveDeviceId(op.device.publicKey)) ? 'invalid-device-key'
      : op.type === 'secret-epoch' && (!isNonNegInt(op.epoch) || op.epoch < 1) ? 'invalid-epoch' : null;
    if (preErr) { invalid.push({ hash: item.hash, reason: preErr }); continue; }
    const ancSet = new Set<string>();
    for (const p of uniqP) { ancSet.add(p); for (const a of ancByHash.get(p) ?? []) ancSet.add(a); }
    const memoKey = uniqP.join(','), ancState = memo.get(memoKey) ?? foldSubset(ancSet);
    memo.set(memoKey, ancState);
    const isRecSigner = ancState.recoveryPublicKey !== undefined && bytesEq(item.signerPublicKey, ancState.recoveryPublicKey) && item.signerDeviceId === deriveDeviceId(ancState.recoveryPublicKey);
    if (!ancState.owners.has(item.signerDeviceId) && !isRecSigner) { invalid.push({ hash: item.hash, reason: 'unauthorized-signer' }); continue; }
    valid.push(item); validByHash.set(item.hash, item); ancByHash.set(item.hash, ancSet);
  }
  const refs = new Set(valid.flatMap((e) => e.entry.parents));
  const heads = valid.filter((e) => !refs.has(e.hash)).map((e) => ({ hash: e.hash, seq: e.entry.seq })).sort((a, b) => compareLex(a.hash, b.hash));
  return { state: foldSubset(new Set(validByHash.keys())), invalid, heads };
}

export const foldMemberState = (entries: readonly DecodedMemberLogEntry[], genesisHash: string): FoldResult => { const { state, invalid } = foldInternal(entries, genesisHash); return { state, invalid }; };
export const isKnown = (s: MemberState, id: string): boolean => s.knownDevices.has(id);
export const isActive = (s: MemberState, id: string): boolean => s.activeDevices.has(id);
export const roleOf = (s: MemberState, id: string): MemberRole | null => { const d = s.knownDevices.get(id); return d ? s.persons.get(d.personId)?.role ?? null : null; };
export const mainPeerTable = (s: MemberState): Map<bigint, KnownDevice> => new Map(Array.from(s.knownDevices.values(), (d) => [deriveMainPeer(d.publicKey), d]));
export const needsNewEpoch = (s: MemberState): boolean => { const rec = new Set(s.epoch.recipients); return rec.size !== s.activeDevices.size || Array.from(rec).some((id) => !s.activeDevices.has(id)); };

function mergeRings(vaultId: string, primary: KeyRing | null, secondary?: KeyRing | null): KeyRing | null {
  const byEpoch = new Map<number, Uint8Array>();
  for (const ring of [secondary, primary]) if (ring?.vaultId === vaultId) for (const s of ring.secrets) byEpoch.set(s.epoch, new Uint8Array(s.secret));
  return byEpoch.size > 0 ? { vaultId, secrets: Array.from(byEpoch, ([epoch, secret]) => ({ epoch, secret })) } : null;
}

interface VerifiedWire { key: string; keySeq: number; hash: string; bytes: Uint8Array; decoded: DecodedEnvelope; isNew: boolean; }

export class MemberLogStore {
  private readonly stored = new Map<string, StoredMemberLogEntry>();
  private readonly hashes = new Set<string>();
  private readonly putState: { conditionalPut?: boolean } = {};
  private genesisHash: string | null = null;
  private currentState: MemberState | null = null;
  private validHeadRefs: ParentRef[] = [];
  private loaded = false;
  constructor(private readonly opts: MemberLogStoreOptions) {}
  state(): MemberState | null { return this.currentState; }
  heads(): string[] { return this.validHeadRefs.map((h) => h.hash); }
  headRefs(): ParentRef[] { return this.validHeadRefs.map((h) => ({ ...h })); }
  missing(heads: readonly string[]): string[] { return heads.filter((h) => !this.hashes.has(h)); }
  getGenesisHash(): string | null { return this.genesisHash; }
  async pinGenesisHash(hash: string): Promise<void> {
    await this.ensureLoaded();
    if (this.genesisHash !== null && this.genesisHash !== hash) throw new Error('genesisHash is already pinned');
    this.genesisHash = hash; await this.opts.localStore.put('meta', META_GENESIS_HASH_KEY, hash);
  }
  async load(keyRing?: KeyRing): Promise<MemberState | null> {
    await this.ensureLoaded(true);
    this.foldStored(mergeRings(this.opts.vaultId, loadKeyRing(this.opts.secureStore), keyRing));
    return this.currentState;
  }
  async refresh(opts?: RefreshMemberLogOptions): Promise<MemberLogRefreshResult> {
    await this.ensureLoaded(true);
    const remoteKeys = await listAllKeys(this.opts.objectStore, `${this.opts.vaultId}/members/log/`);
    const invalid: Array<{ key?: string; hash: string; reason: string }> = [], wires = this.collectStoredWires();
    for (const key of remoteKeys) {
      if (this.stored.has(key)) continue;
      const parsed = parseMemberKey(this.opts.vaultId, key);
      if (!parsed) { invalid.push({ key, hash: '', reason: 'malformed-key' }); continue; }
      const bytes = await this.opts.objectStore.get(key);
      if (!bytes) continue;
      const digest = sha256(bytes), hash = bytesToHex(digest);
      if (base32Encode(digest).slice(0, 16) !== parsed.hash16) { invalid.push({ key, hash, reason: 'key-hash-mismatch' }); continue; }
      const decoded = this.verifyWire(bytes);
      if (typeof decoded === 'string') { invalid.push({ key, hash, reason: decoded }); continue; }
      wires.push({ key, keySeq: parsed.seq, hash, bytes, decoded, isNew: true });
    }
    const baseRing = mergeRings(this.opts.vaultId, loadKeyRing(this.opts.secureStore), opts?.candidateKeyRing);
    const known = new Set(baseRing?.secrets.map((s) => s.epoch) ?? []);
    const rid = opts?.recipientId ?? this.opts.recipientId, priv = opts?.x25519PrivateKey ?? this.opts.x25519PrivateKey?.();
    const fetched = rid && priv && wires.some((w) => w.decoded.header.epoch !== undefined && !known.has(w.decoded.header.epoch))
      ? await fetchLatestKeyRing(this.opts.objectStore, this.opts.vaultId, rid, priv) : null;
    let dec = this.decryptWires(wires, mergeRings(this.opts.vaultId, baseRing, fetched?.keyRing));
    let folded = this.genesisHash ? foldInternal(dec.entries, this.genesisHash) : null;
    let keyRingUpdated = false;
    const okOwner = (id?: string) => Boolean(id && folded && folded.state.epoch.n > 0 && folded.state.owners.has(id));
    if (fetched) {
      if (okOwner(fetched.signerDeviceId)) { cacheKeyRing(this.opts.secureStore, fetched.keyRing); keyRingUpdated = true; }
      else { dec = this.decryptWires(wires, baseRing); folded = this.genesisHash ? foldInternal(dec.entries, this.genesisHash) : null; }
    } else if (opts?.candidateKeyRing && okOwner(opts.candidateSignerDeviceId)) { cacheKeyRing(this.opts.secureStore, opts.candidateKeyRing); keyRingUpdated = true; }
    invalid.push(...dec.invalid);
    const addRec = (k: string, h: string, b: Uint8Array) => this.record({ key: k, hash: h, bytes: new Uint8Array(b) });
    if (dec.acceptedNew.length > 0) { for (const w of dec.acceptedNew) addRec(w.key, w.hash, w.bytes); await this.persistLog(); }
    if (folded) { invalid.push(...folded.invalid); this.currentState = folded.state.epoch.n > 0 ? folded.state : null; this.validHeadRefs = folded.heads; }
    return { state: this.currentState, added: dec.acceptedNew.length, invalid, keyRingUpdated, remoteKeys };
  }
  async append(op: MemberOp, opts: AppendMemberOpOptions): Promise<{ key: string; bytes: Uint8Array; hash: string; state: MemberState }> {
    await this.ensureLoaded();
    const ring = opts.keyRing ?? loadKeyRing(this.opts.secureStore);
    if (!ring) throw new Error('Cannot append member-log entry without a key ring');
    if (op.type === 'genesis' && this.genesisHash !== null) throw new Error('genesisHash is already pinned');
    const parents = op.type === 'genesis' ? [] : (opts.parents ?? this.validHeadRefs);
    const epoch = opts.epoch ?? (op.type === 'genesis' ? 1 : op.type === 'secret-epoch' ? op.epoch : this.currentState?.epoch.n ?? 1);
    const encoded = encodeEntry(op, parents, opts.signer, ring, epoch, this.opts.vaultId, this.opts.pluginVersion ?? '0.3.0', this.opts.loroVersion ?? '1.21.1', opts.createdAt ?? this.opts.clock?.now() ?? Date.now(), this.opts.random);
    await putCreateOnly(this.opts.objectStore, this.opts.localStore, encoded.key, encoded.bytes, { logger: this.opts.logger, state: this.putState });
    if (op.type === 'genesis') await this.pinGenesisHash(encoded.hash);
    this.record({ key: encoded.key, hash: encoded.hash, bytes: new Uint8Array(encoded.bytes) });
    await this.persistLog();
    this.foldStored(mergeRings(this.opts.vaultId, ring, loadKeyRing(this.opts.secureStore)));
    if (!this.currentState) throw new Error('Appended member-log entry failed to produce valid state');
    return { ...encoded, state: this.currentState };
  }
  private record(e: StoredMemberLogEntry): void { this.stored.set(e.key, e); this.hashes.add(e.hash); }
  private persistLog(): Promise<void> { return this.opts.localStore.put('meta', META_MEMBER_LOG_KEY, Array.from(this.stored.values(), (e) => ({ key: e.key, hash: e.hash, bytes: new Uint8Array(e.bytes) }))); }
  private async ensureLoaded(refreshGenesis = false): Promise<void> {
    if (!this.loaded || refreshGenesis) { const p = await this.opts.localStore.get<string>('meta', META_GENESIS_HASH_KEY); if (typeof p === 'string' && p.length > 0) this.genesisHash = p; }
    if (this.loaded) return;
    const saved = await this.opts.localStore.get<StoredMemberLogEntry[]>('meta', META_MEMBER_LOG_KEY);
    if (Array.isArray(saved)) for (const s of saved) if (s?.key && s.hash && s.bytes instanceof Uint8Array) this.record({ key: s.key, hash: s.hash, bytes: new Uint8Array(s.bytes) });
    this.loaded = true;
  }
  private verifyWire(bytes: Uint8Array): DecodedEnvelope | string {
    try { const d = decodeEnvelope(bytes), vr = verifyEnvelope(d, { expectedKind: 'member', expectedVaultId: this.opts.vaultId }); return vr === 'ok' ? d : vr === 'unsupported' ? 'unsupported-envelope' : vr.invalid; }
    catch { return 'malformed-envelope'; }
  }
  private collectStoredWires(): VerifiedWire[] {
    const out: VerifiedWire[] = [];
    for (const s of this.stored.values()) { const p = parseMemberKey(this.opts.vaultId, s.key), d = p ? this.verifyWire(s.bytes) : 'malformed-key'; if (p && typeof d !== 'string') out.push({ key: s.key, keySeq: p.seq, hash: s.hash, bytes: s.bytes, decoded: d, isNew: false }); }
    return out;
  }
  private decryptWires(wires: readonly VerifiedWire[], ring: KeyRing | null) {
    const entries: DecodedMemberLogEntry[] = [], acceptedNew: VerifiedWire[] = [], invalid: Array<{ key?: string; hash: string; reason: string }> = [];
    for (const w of wires) {
      const ep = w.decoded.header.epoch, opened = ring && ep !== undefined ? openPayload(ring, ep, w.decoded.payload, w.decoded.headerBytes) : null;
      if (!opened) { invalid.push({ key: w.key, hash: w.hash, reason: 'no-key' }); continue; }
      if ('reason' in opened) { invalid.push({ key: w.key, hash: w.hash, reason: opened.reason }); continue; }
      const entry = decodeMemberEntry(opened.plaintext);
      if (!entry || entry.seq !== w.keySeq) { invalid.push({ key: w.key, hash: w.hash, reason: entry ? 'key-seq-mismatch' : 'malformed-entry' }); continue; }
      entries.push({ hash: w.hash, entry, signerDeviceId: w.decoded.header.deviceId, signerPublicKey: w.decoded.header.publicKey, envelopeEpoch: ep as number });
      if (w.isNew) acceptedNew.push(w);
    }
    return { entries, acceptedNew, invalid };
  }
  private foldStored(ring: KeyRing | null): void {
    if (!this.genesisHash) { this.currentState = null; this.validHeadRefs = []; return; }
    const folded = foldInternal(this.decryptWires(this.collectStoredWires(), ring).entries, this.genesisHash);
    this.currentState = folded.state.epoch.n > 0 ? folded.state : null; this.validHeadRefs = folded.heads;
  }
}
