import { ed25519 } from '@noble/curves/ed25519';
import {
  FORMAT_VERSION,
  MIN_READER_VERSION,
  VAULT_DOC_ID,
  deriveDeviceId,
  encodeEnvelope,
  updateKey,
} from '../../src/core/sync/envelope';
import {
  ExportedDiagnostics,
  LogBuffer,
  MAX_LOG_ENTRIES,
  redactHash8,
} from '../../src/core/sync/diagnostics';
import { InMemoryLocalStore } from '../../src/core/testing/in-memory-local-store';
import { MemoryDisk } from '../../src/core/testing/memory-disk';
import { EnvelopeSimHarness } from './harness';

const encoder = new TextEncoder();

describe('M0 Simulation Harness (fault-injected signed envelope convergence)', () => {
  it.each([1, 42, 1337, 9001])(
    '3 devices converge on identical verified batch sets under all injected faults (seed=%i)',
    async (seed) => {
      const harness = new EnvelopeSimHarness({ deviceCount: 3, seed });

      const written = await harness.runFaultyWorkload(45, {
        dropRequestProb: 0.4,
        duplicateListProb: 0.5,
        reorderListProb: 0.5,
        maxVisibilityDelayMs: 600,
      });

      expect(written.size).toBeGreaterThan(0);

      // Keep list duplication and reordering enabled during convergence to
      // verify devices converge despite hostile list responses.
      harness.store.setDuplicateListResults(true);
      harness.store.setReorderListResults(seed + 7);

      await harness.converge({ expectedBatches: written });
    },
  );

  it('rejects tampered and mismatched-deviceId envelopes while converging on valid batches', async () => {
    const harness = new EnvelopeSimHarness({ deviceCount: 3, seed: 2026 });

    const written = await harness.runFaultyWorkload(15, {
      dropRequestProb: 0.3,
      duplicateListProb: 0.5,
      reorderListProb: 0.5,
      maxVisibilityDelayMs: 250,
    });

    // Inject a tampered envelope directly into the shared bucket
    const roguePriv = new Uint8Array(32).fill(99);
    const roguePub = ed25519.getPublicKey(roguePriv);
    const rogueDeviceId = deriveDeviceId(roguePub);
    const payload = encoder.encode('legit-before-tamper');
    const validWire = encodeEnvelope(
      {
        kind: 'batch',
        formatVersion: FORMAT_VERSION,
        minReaderVersion: MIN_READER_VERSION,
        pluginVersion: '0.2.0',
        loroVersion: '1.21.1',
        encryption: 'data-key',
        epoch: 1,
        vaultId: harness.vaultId,
        deviceId: rogueDeviceId,
        publicKey: roguePub,
        seq: 1,
        createdAt: harness.clock.now(),
        parts: [{ docId: VAULT_DOC_ID, offset: 0, length: payload.byteLength }],
      },
      payload,
      (bytes) => ed25519.sign(bytes, roguePriv),
    );
    const tamperedWire = validWire.slice();
    tamperedWire[tamperedWire.length - 68 - 1] ^= 0xff;

    const badKey = updateKey(harness.vaultId, rogueDeviceId, 1);
    await harness.store.put(badKey, tamperedWire, { ifNoneMatch: true });

    // Inject a validly-signed envelope whose header deviceId does not match publicKey
    const spoofedDeviceId = 'aaaaaaaaaaaaaaaa';
    const mismatchedWire = encodeEnvelope(
      {
        kind: 'batch',
        formatVersion: FORMAT_VERSION,
        minReaderVersion: MIN_READER_VERSION,
        pluginVersion: '0.2.0',
        loroVersion: '1.21.1',
        encryption: 'data-key',
        epoch: 1,
        vaultId: harness.vaultId,
        deviceId: spoofedDeviceId,
        publicKey: roguePub,
        seq: 1,
        createdAt: harness.clock.now(),
        parts: [{ docId: VAULT_DOC_ID, offset: 0, length: payload.byteLength }],
      },
      payload,
      (bytes) => ed25519.sign(bytes, roguePriv),
    );
    const mismatchedKey = updateKey(harness.vaultId, spoofedDeviceId, 1);
    await harness.store.put(mismatchedKey, mismatchedWire, { ifNoneMatch: true });

    await harness.converge({ expectedBatches: written });

    for (const dev of harness.devices) {
      expect(dev.rejectedKeys.has(badKey)).toBe(true);
      expect(dev.rejectedKeys.has(mismatchedKey)).toBe(true);
    }
  });
});

describe('LogBuffer (ring eviction and recursive redaction)', () => {
  it('evicts oldest entries beyond 5,000 and recursively redacts path/name/text', () => {
    const buf = new LogBuffer();
    for (let i = 0; i < MAX_LOG_ENTRIES + 25; i++) {
      buf.append({
        level: 'info',
        msg: `msg-${i}`,
        data: {
          path: `notes/n-${i}.md`,
          nested: [{ name: `file-${i}.md`, text: `body-${i}` }],
        },
      });
    }

    expect(buf.size).toBe(MAX_LOG_ENTRIES);
    const exported = JSON.parse(buf.export(true)) as ExportedDiagnostics;
    expect(exported.entries).toHaveLength(MAX_LOG_ENTRIES);
    expect(exported.entries[0].msg).toBe('msg-25');
    expect(exported.entries[0].data!.path).toBe(redactHash8('notes/n-25.md'));
    const nested = exported.entries[0].data!.nested as Array<{ name: string; text: string }>;
    expect(nested[0].name).toBe(redactHash8('file-25.md'));
    expect(nested[0].text).toBe(redactHash8('body-25'));
  });
});

describe('InMemoryLocalStore & MemoryDisk test doubles', () => {
  it('supports all 5 stores including deleteMany, keys, and entries', async () => {
    const store = new InMemoryLocalStore();
    await store.put('notes', 'doc-1', new Uint8Array([1, 2]));
    await store.put('bases', 'a.md', { hash: 'abc' });
    await store.put('outbox', 'o1', { id: 'o1' });
    await store.put('outbox', 'o2', { id: 'o2' });
    await store.put('meta', 'cursor', 'k1');
    await store.put('logs', 'ring', [{ msg: 'hi' }]);

    expect(await store.keys('outbox')).toEqual(['o1', 'o2']);
    await store.deleteMany('outbox', ['o1', 'o2']);
    expect(await store.keys('outbox')).toEqual([]);
    expect((await store.entries('meta')).length).toBe(1);
    expect(await store.get('logs', 'ring')).toEqual([{ msg: 'hi' }]);
  });

  it('supports simulateExternalEdit and simulateExternalRename on MemoryDisk', async () => {
    const disk = new MemoryDisk();
    disk.simulateExternalEdit('folder/note.md', encoder.encode('hello'));
    expect(await disk.read('folder/note.md')).toEqual(encoder.encode('hello'));

    disk.simulateExternalRename('folder/note.md', 'archive/note.md');
    expect(await disk.read('folder/note.md')).toBeNull();
    expect(await disk.read('archive/note.md')).toEqual(encoder.encode('hello'));
  });
});
