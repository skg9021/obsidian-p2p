import { Clock, LocalStore, Logger, ObjectStore, Random, SecureStore } from '../ports';
import type { ReadableObservable } from '../sync-core';
import { DeviceIdentity } from '../sync/device-identity';
import { FORMAT_VERSION, base32Encode, vaultJsonKey } from '../sync/envelope';
import { putCreateOnly } from '../sync/store-utils';
import { KeyRing, SECURE_KEY_RING, cacheKeyRing, createEpoch, loadKeyRing } from './crypto';
import { Device, MemberLogStore, MemberOp, MemberRole, MemberState, Person } from './log';

const DEFAULT_PLUGIN_VERSION = '0.2.0';
const DEFAULT_LORO_VERSION = '1.21.1';
const SECRET_KEY_LEN = 32;
const PERSON_ID_BYTES = 16;
const PUBKEY_LEN = 32;
const textEncoder = new TextEncoder();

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
      const res = await memberLog.refresh();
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
  };
}
