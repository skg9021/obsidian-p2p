import fc from 'fast-check';
import { SimHarness } from './harness';

const REGRESSION_SEEDS = [1, 7, 42, 1337, 20261215, -210072822];

const PATH_POOL = [
  'Alpha.md',
  'Beta.md',
  'Daily/2026-12-15.md',
  'Projects/Plan.md',
  'Projects/Notes.md',
];

type SimOp =
  | { kind: 'create'; dev: number; path: string }
  | { kind: 'append'; dev: number; pathIdx: number }
  | { kind: 'rename'; dev: number; pathIdx: number; target: string }
  | { kind: 'delete'; dev: number; pathIdx: number }
  | { kind: 'external-edit'; dev: number; pathIdx: number }
  | { kind: 'external-rename'; dev: number; pathIdx: number; target: string }
  | { kind: 'reopen'; dev: number }
  | { kind: 'sync-one'; dev: number }
  | { kind: 'deliver-one'; dev: number };

const opArb: fc.Arbitrary<SimOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('create' as const),
      dev: fc.integer({ min: 0, max: 2 }),
      path: fc.constantFrom(...PATH_POOL),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('append' as const),
      dev: fc.integer({ min: 0, max: 2 }),
      pathIdx: fc.integer({ min: 0, max: 10 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('rename' as const),
      dev: fc.integer({ min: 0, max: 2 }),
      pathIdx: fc.integer({ min: 0, max: 10 }),
      target: fc.constantFrom(...PATH_POOL),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('delete' as const),
      dev: fc.integer({ min: 0, max: 2 }),
      pathIdx: fc.integer({ min: 0, max: 10 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('external-edit' as const),
      dev: fc.integer({ min: 0, max: 2 }),
      pathIdx: fc.integer({ min: 0, max: 10 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('external-rename' as const),
      dev: fc.integer({ min: 0, max: 2 }),
      pathIdx: fc.integer({ min: 0, max: 10 }),
      target: fc.constantFrom(...PATH_POOL),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('reopen' as const),
      dev: fc.integer({ min: 0, max: 2 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('sync-one' as const),
      dev: fc.integer({ min: 0, max: 2 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('deliver-one' as const),
      dev: fc.integer({ min: 0, max: 2 }),
    }),
  },
);

async function runRandomizedWorkload(ops: SimOp[], seed: number): Promise<void> {
  const harness = new SimHarness({ deviceCount: 3, seed });
  const pendingExternal = new Set<number>();
  // Track external-edit tokens by (device -> path -> tokens) until reopen()
  // resolves each path to its post-A5 docId (in-place edit keeps docId;
  // modified-and-moved creates a new docId per A5).
  const pendingExternalTokens = new Map<number, Map<string, string[]>>();
  const insertedTokensByDoc = new Map<string, string[]>();
  let opSeq = 0;

  const recordToken = (docId: string | undefined, token: string): void => {
    if (!docId) {
      return;
    }
    const list = insertedTokensByDoc.get(docId);
    if (list) {
      list.push(token);
    } else {
      insertedTokensByDoc.set(docId, [token]);
    }
  };

  const recordPendingExternalToken = (devIdx: number, path: string, token: string): void => {
    let byPath = pendingExternalTokens.get(devIdx);
    if (!byPath) {
      byPath = new Map<string, string[]>();
      pendingExternalTokens.set(devIdx, byPath);
    }
    const list = byPath.get(path);
    if (list) {
      list.push(token);
    } else {
      byPath.set(path, [token]);
    }
  };

  const reopenDevice = async (devIdx: number): Promise<void> => {
    const d = harness.devices[devIdx];
    await d.reopen();
    pendingExternal.delete(devIdx);
    const byPath = pendingExternalTokens.get(devIdx);
    if (byPath) {
      for (const [p, tokens] of byPath.entries()) {
        const docId = d.view.entries.get(p)?.docId;
        for (const t of tokens) {
          recordToken(docId, t);
        }
      }
      pendingExternalTokens.delete(devIdx);
    }
  };

  try {
    for (const op of ops) {
      opSeq += 1;
      const dev = harness.devices[op.dev];

      switch (op.kind) {
        case 'create': {
          if (pendingExternal.has(op.dev)) {
            await reopenDevice(op.dev);
          }
          if (!dev.view.entries.has(op.path)) {
            const token = `[C${opSeq}:d${op.dev}]`;
            const docId = await dev.createNote(op.path, `${token}\n`);
            recordToken(docId, token);
          }
          break;
        }
        case 'append': {
          if (pendingExternal.has(op.dev)) {
            await reopenDevice(op.dev);
          }
          const livePaths = Array.from(dev.view.entries.keys()).sort();
          if (livePaths.length > 0) {
            const path = livePaths[op.pathIdx % livePaths.length];
            const entry = dev.view.entries.get(path);
            const token = `[E${opSeq}:d${op.dev}]`;
            await dev.appendNote(path, `${token}\n`);
            recordToken(entry?.docId, token);
          }
          break;
        }
        case 'rename': {
          if (pendingExternal.has(op.dev)) {
            await reopenDevice(op.dev);
          }
          const livePaths = Array.from(dev.view.entries.keys()).sort();
          if (livePaths.length > 0) {
            const oldPath = livePaths[op.pathIdx % livePaths.length];
            if (oldPath !== op.target && !dev.view.entries.has(op.target)) {
              await dev.renameNote(oldPath, op.target);
            }
          }
          break;
        }
        case 'delete': {
          if (pendingExternal.has(op.dev)) {
            await reopenDevice(op.dev);
          }
          const livePaths = Array.from(dev.view.entries.keys()).sort();
          if (livePaths.length > 0) {
            const path = livePaths[op.pathIdx % livePaths.length];
            await dev.deleteNote(path);
          }
          break;
        }
        case 'external-edit': {
          const livePaths = Array.from(dev.view.entries.keys()).sort();
          if (livePaths.length > 0) {
            const path = livePaths[op.pathIdx % livePaths.length];
            const existing = await dev.readText(path);
            const entry = dev.view.entries.get(path);
            if (existing !== null && entry) {
              const token = `[X${opSeq}:d${op.dev}]`;
              dev.simulateExternalEdit(path, `${existing}${token}\n`);
              pendingExternal.add(op.dev);
              recordPendingExternalToken(op.dev, path, token);
            }
          }
          break;
        }
        case 'external-rename': {
          const livePaths = Array.from(dev.view.entries.keys()).sort();
          if (livePaths.length > 0) {
            const oldPath = livePaths[op.pathIdx % livePaths.length];
            if (
              oldPath !== op.target &&
              (await dev.disk.read(oldPath)) !== null &&
              (await dev.disk.read(op.target)) === null
            ) {
              dev.simulateExternalRename(oldPath, op.target);
              pendingExternal.add(op.dev);
              const byPath = pendingExternalTokens.get(op.dev);
              const movedTokens = byPath?.get(oldPath);
              if (byPath && movedTokens) {
                byPath.delete(oldPath);
                const existingAtTarget = byPath.get(op.target) ?? [];
                byPath.set(op.target, [...existingAtTarget, ...movedTokens]);
              }
            }
          }
          break;
        }
        case 'reopen': {
          await reopenDevice(op.dev);
          break;
        }
        case 'sync-one': {
          harness.flushDevice(op.dev);
          break;
        }
        case 'deliver-one': {
          await harness.deliverTo(op.dev, true);
          break;
        }
      }
    }

    // Reopen any devices with un-scanned external edits, then converge
    for (const idx of Array.from(pendingExternal)) {
      await reopenDevice(idx);
    }
    await harness.converge({ shuffleDelivery: true });
    await harness.assertConverged(insertedTokensByDoc);
  } finally {
    await harness.close();
  }
}

describe('M1 Multi-device merge properties & CUJs', () => {
  it('property: 3 devices converge with zero conflict files and zero lost inserted text (200 runs)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 4, maxLength: 16 }),
        fc.integer({ min: 1, max: 100000 }),
        async (ops, seed) => {
          await runRandomizedWorkload(ops, seed);
        },
      ),
      { numRuns: 200 },
    );
  });

  it.each(REGRESSION_SEEDS)(
    'regression seed %i converges cleanly under concurrent operations',
    async (seed) => {
      await fc.assert(
        fc.asyncProperty(fc.array(opArb, { minLength: 8, maxLength: 16 }), async (ops) => {
          await runRandomizedWorkload(ops, seed);
        }),
        { numRuns: 5, seed },
      );
    },
  );

  it('property: concurrent offline same-path creates with mixed identical/differing templates converge cleanly (200 runs)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ minLength: 1, maxLength: 30 }), { minLength: 3, maxLength: 3 }),
        fc.boolean(),
        fc.integer({ min: 1, max: 100000 }),
        async (templates, identical, seed) => {
          const harness = new SimHarness({ deviceCount: 3, seed });
          try {
            const path = 'Daily/2026-12-15.md';
            for (let i = 0; i < 3; i++) {
              const content = identical ? templates[0] : `${templates[i]}-[dev${i}]`;
              await harness.devices[i].createNote(path, content);
            }
            await harness.converge({ shuffleDelivery: true });
            await harness.assertConverged();

            expect(harness.devices[0].view.entries.size).toBe(1);
            const finalText = await harness.devices[0].readText(path);
            if (identical) {
              expect(finalText).toBe(templates[0]);
            } else {
              for (let i = 0; i < 3; i++) {
                expect(finalText).toContain(`[dev${i}]`);
              }
            }
          } finally {
            await harness.close();
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  describe('Explicit CUJ scenarios', () => {
    it('CUJ 3 (identical template): same daily note created offline on 2 devices dedupes and emits merge notice', async () => {
      const harness = new SimHarness({ deviceCount: 2, seed: 301 });
      try {
        const [desktop, phone] = harness.devices;
        const template = '# 2026-12-15\n\n- [ ] Standup\n';

        await desktop.createNote('Daily/2026-12-15.md', template);
        await phone.createNote('Daily/2026-12-15.md', template);

        await harness.converge();
        await harness.assertConverged();

        expect(desktop.view.entries.size).toBe(1);
        expect(await desktop.readText('Daily/2026-12-15.md')).toBe(template);
        expect(await phone.readText('Daily/2026-12-15.md')).toBe(template);
        expect(
          desktop.viewNotices.some((n) => n.message === 'Merged: created on 2 devices.'),
        ).toBe(true);
      } finally {
        await harness.close();
      }
    });

    it('CUJ 3 (differing templates): both versions appear in identical order in one note with merge notice', async () => {
      const harness = new SimHarness({ deviceCount: 2, seed: 302 });
      try {
        const [desktop, phone] = harness.devices;

        await desktop.createNote('Daily/2026-12-15.md', 'Desktop 09:00\n');
        await phone.createNote('Daily/2026-12-15.md', 'Phone 09:01\n');

        await harness.converge();
        await harness.assertConverged();

        const desktopText = (await desktop.readText('Daily/2026-12-15.md'))!;
        const phoneText = (await phone.readText('Daily/2026-12-15.md'))!;
        expect(desktopText).toBe(phoneText);
        expect(desktopText).toContain('Desktop 09:00');
        expect(desktopText).toContain('Phone 09:01');
        expect(
          desktop.viewNotices.some((n) => n.message === 'Merged: created on 2 devices.'),
        ).toBe(true);
      } finally {
        await harness.close();
      }
    });

    it('CUJ 4: agent edits on disk while Obsidian is closed merge with concurrent phone edit and tag "external edit"', async () => {
      const harness = new SimHarness({ deviceCount: 2, seed: 401 });
      try {
        const [desktop, phone] = harness.devices;
        const docId = (await desktop.createNote('Ideas.md', 'Base idea\n'))!;
        await harness.converge();

        // Phone edits Ideas.md while desktop Obsidian is closed
        await phone.editNote('Ideas.md', 'Phone intro\nBase idea\n');
        harness.flushDevice(1);

        // Agent appends a paragraph to Ideas.md on desktop disk while closed
        desktop.simulateExternalEdit('Ideas.md', 'Base idea\nAgent paragraph\n');

        // Desktop reopens: imports phone's remote edit, then runs startupScan
        await harness.deliverTo(0);
        await desktop.reopen();
        await harness.converge();
        await harness.assertConverged();

        const finalText = (await desktop.readText('Ideas.md'))!;
        expect(finalText).toContain('Phone intro');
        expect(finalText).toContain('Base idea');
        expect(finalText).toContain('Agent paragraph');

        const doc = await desktop.noteStore.get(docId);
        const changes = Array.from(doc.getAllChanges().values()).flat();
        expect(changes.some((c) => c.message === 'external edit')).toBe(true);
      } finally {
        await harness.close();
      }
    });

    it('CUJ 7: delete on desktop vs offline edit on phone restores the note on both devices with notice', async () => {
      const harness = new SimHarness({ deviceCount: 2, seed: 701 });
      try {
        const [desktop, phone] = harness.devices;
        await desktop.createNote('Plan.md', 'Step 1\n');
        await harness.converge();

        // Desktop deletes Plan.md while phone edits it offline
        await desktop.deleteNote('Plan.md');
        expect(desktop.view.entries.has('Plan.md')).toBe(false);

        await phone.appendNote('Plan.md', 'Step 2 from phone\n');

        await harness.converge();
        await harness.assertConverged();

        expect(desktop.view.entries.has('Plan.md')).toBe(true);
        expect(phone.view.entries.has('Plan.md')).toBe(true);
        expect(await desktop.readText('Plan.md')).toContain('Step 2 from phone');
        expect(
          desktop.viewNotices.some(
            (n) =>
              n.message ===
              'Plan.md was restored because it was edited on another device after being deleted.',
          ),
        ).toBe(true);
      } finally {
        await harness.close();
      }
    });
  });
});
