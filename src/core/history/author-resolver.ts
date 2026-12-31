import { bridgePeer } from '../members/crypto';
import { type KnownDevice, type MemberState, mainPeerTable } from '../members/log';
import type { HistoryAuthor } from './history-types';

const BRIDGE_WAVES: ReadonlyArray<readonly [number, number]> = [
  [1, 16],
  [17, 128],
  [129, 1024],
  [1025, 4096],
];

type MemberAuthor = Extract<HistoryAuthor, { kind: 'member' }>;

function toMemberAuthor(state: MemberState, device: KnownDevice): MemberAuthor | null {
  const person = state.persons.get(device.personId);
  if (!person) return null;
  const removed =
    Object.prototype.hasOwnProperty.call(state.removed, device.deviceId) ||
    !state.activeDevices.has(device.deviceId);
  return { kind: 'member', personId: person.personId, displayName: person.displayName, deviceName: device.deviceName, removed };
}

/** O(1) main-peer lookup + progressive geometric bridge-peer waves cached per MemberState (§12). */
export function createAuthorResolver(getMemberState: () => MemberState | null): (peer: bigint) => HistoryAuthor {
  let cachedState: MemberState | null = null;
  let mainPeers = new Map<bigint, MemberAuthor>();
  let bridgePeers = new Map<bigint, MemberAuthor>();
  let knownAuthors: Array<{ publicKey: Uint8Array; author: MemberAuthor }> = [];
  let nextWave = 0;

  return (peer: bigint): HistoryAuthor => {
    const state = getMemberState();
    if (state !== cachedState) {
      cachedState = state;
      mainPeers = new Map();
      bridgePeers = new Map();
      knownAuthors = [];
      nextWave = 0;
      if (state) {
        for (const [mainPeer, device] of mainPeerTable(state)) {
          const author = toMemberAuthor(state, device);
          if (author) {
            mainPeers.set(mainPeer, author);
            knownAuthors.push({ publicKey: device.publicKey, author });
          }
        }
      }
    }
    if (!state) return { kind: 'unknown' };

    const hit = mainPeers.get(peer) ?? bridgePeers.get(peer);
    if (hit) return { ...hit };

    while (nextWave < BRIDGE_WAVES.length) {
      const [start, end] = BRIDGE_WAVES[nextWave++];
      for (const entry of knownAuthors) {
        for (let k = start; k <= end; k++) {
          const bp = bridgePeer(entry.publicKey, k);
          if (!bridgePeers.has(bp)) bridgePeers.set(bp, entry.author);
        }
      }
      const found = bridgePeers.get(peer);
      if (found) return { ...found };
    }
    return { kind: 'unknown' };
  };
}
