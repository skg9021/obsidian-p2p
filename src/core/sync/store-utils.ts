import { sha256 } from '@noble/hashes/sha256';
import { LocalStore, Logger, ObjectStore, ObjectStoreError } from '../ports';

export const META_CONDITIONAL_PUT_KEY = 'uploader:conditionalPut';

export function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function sha256Hex(bytes: Uint8Array): string {
  const digest = sha256(bytes);
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function extractSegmentAfterPrefix(
  basePrefix: string,
  fullPrefix: string,
): string | null {
  if (!fullPrefix.startsWith(basePrefix)) return null;
  const rest = fullPrefix.slice(basePrefix.length).replace(/\/+$/, '');
  if (rest.length === 0 || rest.includes('/')) return null;
  return rest;
}

export async function listAllPrefixes(
  objectStore: ObjectStore,
  prefix: string,
): Promise<string[]> {
  const prefixes = new Set<string>();
  let startAfter: string | undefined;

  for (;;) {
    const page = await objectStore.list(prefix, { delimiter: '/', startAfter });
    let lastItem: string | undefined;
    for (const p of page.prefixes) {
      prefixes.add(p);
      if (!lastItem || p > lastItem) lastItem = p;
    }
    for (const entry of page.entries) {
      if (!lastItem || entry.key > lastItem) lastItem = entry.key;
    }
    if (!page.truncated || !lastItem || lastItem === startAfter) {
      break;
    }
    startAfter = lastItem;
  }

  return Array.from(prefixes).sort(compareLex);
}

export async function listAllKeys(
  objectStore: ObjectStore,
  prefix: string,
  initialStartAfter?: string,
): Promise<string[]> {
  const keySet = new Set<string>();
  let startAfter = initialStartAfter;

  for (;;) {
    const page = await objectStore.list(prefix, { startAfter });
    let maxKey: string | undefined;
    for (const entry of page.entries) {
      const { key } = entry;
      if (initialStartAfter !== undefined && key <= initialStartAfter) {
        continue;
      }
      keySet.add(key);
      if (!maxKey || key > maxKey) maxKey = key;
    }
    if (!page.truncated || !maxKey || maxKey === startAfter) {
      break;
    }
    startAfter = maxKey;
  }

  return Array.from(keySet).sort(compareLex);
}

export function isUnsupportedConditionalPutError(err: unknown): boolean {
  return (
    err instanceof ObjectStoreError &&
    err.op === 'put' &&
    (err.status === 501 || err.status === 400)
  );
}

export async function putCreateOnly(
  objectStore: ObjectStore,
  localStore: LocalStore,
  key: string,
  body: Uint8Array,
  opts?: { logger?: Logger; state?: { conditionalPut?: boolean } },
): Promise<'created' | 'exists'> {
  let useConditional = opts?.state?.conditionalPut;
  if (useConditional === undefined) {
    const saved = await localStore.get<boolean>('meta', META_CONDITIONAL_PUT_KEY);
    useConditional = saved !== false;
    if (opts?.state) {
      opts.state.conditionalPut = useConditional;
    }
  }

  if (useConditional) {
    try {
      return await objectStore.put(key, body, { ifNoneMatch: true });
    } catch (err) {
      if (isUnsupportedConditionalPutError(err)) {
        if (opts?.state) {
          opts.state.conditionalPut = false;
        }
        await localStore.put('meta', META_CONDITIONAL_PUT_KEY, false);
        opts?.logger?.warn('Bucket rejected If-None-Match; falling back to HEAD + PUT', {
          status: err instanceof ObjectStoreError ? err.status : undefined,
        });
      } else {
        throw err;
      }
    }
  }

  if (await objectStore.head(key)) {
    return 'exists';
  }
  await objectStore.put(key, body);
  return 'created';
}
