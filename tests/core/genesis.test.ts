import { LoroDoc } from 'loro-crdt';
import { genesisPeerFor, genesisUpdate } from '../../src/core/model/genesis';

describe('genesisUpdate (A2)', () => {
  const docId = 'abcdefghijklmnop234567abcd';

  it('deduplicates identical initial content created offline on two devices', () => {
    const template = '# Daily Note\n\n- [ ] Review PRs\n';
    const g1 = genesisUpdate(docId, template);
    const g2 = genesisUpdate(docId, template);

    expect(g1.peer).toBe(g2.peer);

    const docA = new LoroDoc();
    docA.setPeerId(100n);
    docA.import(g1.bytes);

    const docB = new LoroDoc();
    docB.setPeerId(200n);
    docB.import(g2.bytes);

    // Exchange updates in both directions
    docA.import(docB.export({ mode: 'update' }));
    docB.import(docA.export({ mode: 'update' }));

    expect(docA.getText('text').toString()).toBe(template);
    expect(docB.getText('text').toString()).toBe(template);
  });

  it('orders differing initial content identically regardless of import order', () => {
    const textA = 'Created on phone at 09:00\n';
    const textB = 'Created on laptop at 09:01\n';

    const gA = genesisUpdate(docId, textA);
    const gB = genesisUpdate(docId, textB);
    expect(gA.peer).not.toBe(gB.peer);

    // Order 1: A then B
    const doc1 = new LoroDoc();
    doc1.setPeerId(1n);
    doc1.import(gA.bytes);
    doc1.import(gB.bytes);

    // Order 2: B then A
    const doc2 = new LoroDoc();
    doc2.setPeerId(2n);
    doc2.import(gB.bytes);
    doc2.import(gA.bytes);

    const merged1 = doc1.getText('text').toString();
    const merged2 = doc2.getText('text').toString();
    expect(merged1).toBe(merged2);
    expect(merged1).toContain(textA);
    expect(merged1).toContain(textB);
  });

  it('handles empty initial text cleanly', () => {
    const g = genesisUpdate(docId, '');
    expect(typeof g.peer).toBe('bigint');
    expect(g.peer).toBe(genesisPeerFor(docId, ''));

    const doc = new LoroDoc();
    doc.import(g.bytes);
    expect(doc.getText('text').toString()).toBe('');
  });
});
