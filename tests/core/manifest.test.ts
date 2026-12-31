import {
  ManifestDocEntry,
  ManifestPayload,
  PolledBatchHeaderSummary,
  buildCumulativeManifest,
  mergeManifests,
  vvDominates,
  vvEqual,
} from '../../src/core/sync/compactor';
import { VAULT_DOC_ID } from '../../src/core/sync/envelope';

describe('Manifest helpers (mergeManifests & buildCumulativeManifest)', () => {
  it('merges manifests by selecting dominating vv entry', () => {
    const older: ManifestPayload = {
      docs: {
        [VAULT_DOC_ID]: {
          snapshot: 'snap-v1',
          vv: { '100': 2 },
          covered: { devA: 2 },
        },
        'doc-a': {
          snapshot: 'snap-a1',
          vv: { '100': 1 },
          covered: { devA: 1 },
        },
      },
    };
    const newer: ManifestPayload = {
      docs: {
        [VAULT_DOC_ID]: {
          snapshot: 'snap-v2',
          vv: { '100': 4, '200': 1 },
          covered: { devA: 4, devB: 1 },
        },
        'doc-a': {
          snapshot: 'snap-a2',
          vv: { '100': 3 },
          covered: { devA: 3 },
        },
      },
    };

    const merged = mergeManifests([older, newer]);
    expect(merged.get(VAULT_DOC_ID)?.entries).toHaveLength(1);
    expect(merged.get(VAULT_DOC_ID)?.entries[0].snapshot).toBe('snap-v2');
    expect(merged.get(VAULT_DOC_ID)?.covered).toEqual({ devA: 4, devB: 1 });

    expect(merged.get('doc-a')?.entries).toHaveLength(1);
    expect(merged.get('doc-a')?.entries[0].snapshot).toBe('snap-a2');
  });

  it('keeps both concurrent manifest entries with per-device min covered (missing device = 0)', () => {
    const fromA: ManifestPayload = {
      docs: {
        [VAULT_DOC_ID]: {
          snapshot: 'snap-from-a',
          vv: { '100': 5, '200': 1 },
          covered: { devA: 5, devB: 1, devC: 3 },
        },
      },
    };
    const fromB: ManifestPayload = {
      docs: {
        [VAULT_DOC_ID]: {
          snapshot: 'snap-from-b',
          vv: { '100': 2, '200': 6 },
          // Note: devC is missing here -> treated as 0
          covered: { devA: 2, devB: 6 },
        },
      },
    };

    const merged = mergeManifests([fromA, fromB]);
    const vaultMerged = merged.get(VAULT_DOC_ID)!;
    expect(vaultMerged.entries).toHaveLength(2);
    expect(vaultMerged.entries.map((e) => e.snapshot)).toEqual(['snap-from-a', 'snap-from-b']);
    // devA: min(5, 2) = 2; devB: min(1, 6) = 1; devC: min(3, 0) = 0 (omitted)
    expect(vaultMerged.covered).toEqual({ devA: 2, devB: 1 });
  });

  it('carries forward all known docs and advances covered on unchanged docs via polled batch headers', () => {
    const prev = mergeManifests([
      {
        docs: {
          [VAULT_DOC_ID]: {
            snapshot: 'vault-old',
            vv: { '100': 2 },
            covered: { devA: 2 },
          },
          'doc-unfetched': {
            snapshot: 'unfetched-snap',
            vv: { '100': 1 },
            covered: { devA: 2, devB: 1 },
          },
          'doc-touched': {
            snapshot: 'touched-snap',
            vv: { '100': 1 },
            covered: { devA: 2 },
          },
        },
      },
    ]);

    const polledHeaders: PolledBatchHeaderSummary[] = [
      { deviceId: 'devA', seq: 3, touchedDocIds: [VAULT_DOC_ID] },
      { deviceId: 'devA', seq: 4, touchedDocIds: ['doc-touched'] },
      { deviceId: 'devA', seq: 5, touchedDocIds: ['doc-other'] },
      // devB has a gap (seq 3 without seq 2) -> must NOT advance past 1
      { deviceId: 'devB', seq: 3, touchedDocIds: ['doc-other'] },
    ];

    const updatedDocs = new Map<string, ManifestDocEntry>([
      [
        VAULT_DOC_ID,
        {
          snapshot: 'vault-new',
          vv: { '100': 5 },
          covered: { devA: 5, devB: 1 },
        },
      ],
    ]);

    const next = buildCumulativeManifest(prev, updatedDocs, polledHeaders);

    // Vault updated
    expect(next.docs[VAULT_DOC_ID].snapshot).toBe('vault-new');
    // Unfetched doc carried forward and devA covered advanced 2 -> 5, devB stayed at 1 due to gap
    expect(next.docs['doc-unfetched'].snapshot).toBe('unfetched-snap');
    expect(next.docs['doc-unfetched'].covered).toEqual({ devA: 5, devB: 1 });
    // Touched doc advanced to 3 (before seq 4 touched it), stopped at 3
    expect(next.docs['doc-touched'].snapshot).toBe('touched-snap');
    expect(next.docs['doc-touched'].covered).toEqual({ devA: 3 });
  });

  it('throws if VAULT_DOC_ID is missing from cumulative manifest', () => {
    const emptyPrev = mergeManifests([]);
    expect(() => buildCumulativeManifest(emptyPrev, new Map())).toThrow(/vault/i);
  });

  it('compares version vectors accurately', () => {
    expect(vvDominates({ a: 2, b: 1 }, { a: 2 })).toBe(true);
    expect(vvDominates({ a: 2 }, { a: 2, b: 1 })).toBe(false);
    expect(vvEqual({ a: 2, b: 0 }, { a: 2 })).toBe(true);
  });

  it('preserves textHash through mergeManifests and buildCumulativeManifest while omitting it on VAULT_DOC_ID', () => {
    const merged = mergeManifests([
      { docs: { [VAULT_DOC_ID]: { snapshot: 'v1', vv: { '1': 1 }, covered: { devA: 1 } }, 'doc-keep': { snapshot: 'k1', vv: { '1': 1 }, covered: { devA: 1 }, textHash: 'hash-keep' }, 'doc-dom': { snapshot: 'd1', vv: { '1': 1 }, covered: { devA: 1 }, textHash: 'hash-old' } } },
      { docs: { [VAULT_DOC_ID]: { snapshot: 'v2', vv: { '1': 2 }, covered: { devA: 2 } }, 'doc-dom': { snapshot: 'd2', vv: { '1': 2 }, covered: { devA: 2 }, textHash: 'hash-new' } } },
    ]);
    expect([merged.get('doc-keep')?.entries[0].textHash, merged.get('doc-dom')?.entries[0].textHash, merged.get(VAULT_DOC_ID)?.entries[0].textHash]).toEqual(['hash-keep', 'hash-new', undefined]);
    const next = buildCumulativeManifest(merged, new Map([
      [VAULT_DOC_ID, { snapshot: 'v3', vv: { '1': 3 }, covered: { devA: 3 } }],
      ['doc-upd', { snapshot: 'u1', vv: { '1': 3 }, covered: { devA: 3 }, textHash: 'hash-upd' }],
    ]));
    expect([next.docs[VAULT_DOC_ID].textHash, next.docs['doc-keep'].textHash, next.docs['doc-dom'].textHash, next.docs['doc-upd'].textHash]).toEqual([undefined, 'hash-keep', 'hash-new', 'hash-upd']);
  });
});
