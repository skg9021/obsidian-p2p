import { sha256 } from '@noble/hashes/sha256';
import { base32Encode } from '../sync/envelope';

const DOC_ID_LEN = 26;
const encoder = new TextEncoder();

export type RegistryLookup =
  | ReadonlySet<string>
  | ReadonlyMap<string, unknown>
  | { has(docId: string): boolean }
  | Record<string, unknown>;

function hasDocId(registry: RegistryLookup, docId: string): boolean {
  if (typeof (registry as { has?: unknown }).has === 'function') {
    return (registry as { has(key: string): boolean }).has(docId);
  }
  return Object.prototype.hasOwnProperty.call(registry, docId);
}

/**
 * Canonical path key for case-insensitive, NFC-normalized matching.
 */
export function normalizePathKey(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '').normalize('NFC').toLowerCase();
}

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
 * Deterministic doc ID (A2):
 *   base32(sha256(utf8(vaultId) || 0x00 || utf8(lowercase(NFC(path))) || 0x00 || utf8(String(n))))[0..26]
 *
 * `n` starts at 0 and increments while the candidate ID exists anywhere in
 * `registry` (whether live or soft-deleted).
 */
export function docIdFor(vaultId: string, path: string, registry: RegistryLookup): string {
  if (vaultId.length === 0) {
    throw new Error('vaultId must not be empty');
  }
  const normalizedPath = normalizePathKey(path);
  if (normalizedPath.length === 0) {
    throw new Error('path must not be empty');
  }

  const vaultBytes = encoder.encode(vaultId);
  const pathBytes = encoder.encode(normalizedPath);

  for (let n = 0; ; n++) {
    const nBytes = encoder.encode(String(n));
    const digest = sha256(concatWithNull([vaultBytes, pathBytes, nBytes]));
    const candidate = base32Encode(digest).slice(0, DOC_ID_LEN);
    if (!hasDocId(registry, candidate)) {
      return candidate;
    }
  }
}
