import { docIdFor } from '../../src/core/model/doc-id';

describe('docIdFor (A2)', () => {
  const vaultId = 'vault-abc123';

  it('produces a 26-character lowercase RFC 4648 Base32 ID', () => {
    const id = docIdFor(vaultId, 'Daily/2026-12-15.md', new Set());
    expect(id).toHaveLength(26);
    expect(id).toMatch(/^[a-z2-7]{26}$/);
  });

  it('is deterministic for the same vaultId, path, and registry', () => {
    const id1 = docIdFor(vaultId, 'Notes/Hello.md', new Set());
    const id2 = docIdFor(vaultId, 'Notes/Hello.md', new Set());
    expect(id1).toBe(id2);
  });

  it('normalizes case, slashes, and Unicode NFC/NFD identically', () => {
    const nfc = 'Caf\u00e9/Note.md';
    const nfd = 'Cafe\u0301/note.md';
    const upper = 'CAF\u00c9\\NOTE.MD';
    const leadingSlash = '/caf\u00e9/Note.md';

    const base = docIdFor(vaultId, nfc, new Set());
    expect(docIdFor(vaultId, nfd, new Set())).toBe(base);
    expect(docIdFor(vaultId, upper, new Set())).toBe(base);
    expect(docIdFor(vaultId, leadingSlash, new Set())).toBe(base);
  });

  it('produces different IDs for different vaults or paths', () => {
    const a = docIdFor('vault-1', 'Note.md', new Set());
    const b = docIdFor('vault-2', 'Note.md', new Set());
    const c = docIdFor('vault-1', 'Other.md', new Set());
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });

  it('increments n when candidate docId already exists in registry (live or deleted)', () => {
    const n0 = docIdFor(vaultId, 'Plan.md', new Set());
    const registry = new Set<string>([n0]);
    const n1 = docIdFor(vaultId, 'Plan.md', registry);
    expect(n1).not.toBe(n0);
    expect(n1).toHaveLength(26);

    // Works with Map and plain Record registries too
    const mapRegistry = new Map<string, unknown>([
      [n0, { deleted: true }],
      [n1, { deleted: false }],
    ]);
    const n2 = docIdFor(vaultId, 'Plan.md', mapRegistry);
    expect(n2).not.toBe(n0);
    expect(n2).not.toBe(n1);

    const recordRegistry: Record<string, unknown> = { [n0]: {} };
    expect(docIdFor(vaultId, 'Plan.md', recordRegistry)).toBe(n1);
  });

  it('rejects empty vaultId or empty path', () => {
    expect(() => docIdFor('', 'Note.md', new Set())).toThrow();
    expect(() => docIdFor(vaultId, '', new Set())).toThrow();
    expect(() => docIdFor(vaultId, '///', new Set())).toThrow();
  });
});
