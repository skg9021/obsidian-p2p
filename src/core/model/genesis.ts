import { sha256 } from '@noble/hashes/sha256';
import { LoroDoc } from 'loro-crdt';

const encoder = new TextEncoder();
const GENESIS_PREFIX = encoder.encode('genesis');

function concatWithNull(parts: Uint8Array[]): Uint8Array {
  let total = parts.length > 0 ? parts.length - 1 : 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) {
      out[offset++] = 0x00;
    }
    out.set(parts[i], offset);
    offset += parts[i].length;
  }
  return out;
}

/**
 * Deterministic 64-bit big-endian genesis peer ID:
 *   u64(sha256(utf8("genesis") || 0x00 || utf8(docId) || 0x00 || utf8(text)))
 */
export function genesisPeerFor(docId: string, text: string): bigint {
  const digest = sha256(
    concatWithNull([GENESIS_PREFIX, encoder.encode(docId), encoder.encode(text)]),
  );
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  return view.getBigUint64(0, false);
}

/**
 * Builds the deterministic initial insert update for a note (A2).
 *
 * Two devices creating the same `docId` with byte-identical `text` produce
 * byte-identical operations with the same `(peer, counter)`, so Loro dedupes
 * them to a single copy. Differing initial content yields distinct genesis
 * peers, which Loro orders identically on every device regardless of import
 * order.
 */
export function genesisUpdate(
  docId: string,
  text: string,
): { peer: bigint; bytes: Uint8Array } {
  const peer = genesisPeerFor(docId, text);
  const doc = new LoroDoc();
  doc.setPeerId(peer);
  doc.setRecordTimestamp(false);

  if (text.length > 0) {
    doc.getText('text').insert(0, text);
    doc.commit();
  }

  return {
    peer,
    bytes: doc.export({ mode: 'update' }),
  };
}
