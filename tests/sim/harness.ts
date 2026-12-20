import { Clock } from '../../src/core/ports';
import { InMemoryObjectStore } from '../../src/core/testing/in-memory-object-store';
import { FaultInjectionConfig, Scheduler } from './scheduler';
import { EnvelopeSimDevice, RawUpdateBundle, SimDevice } from './sim-device';

/**
 * Multi-device simulation harness (M1 direct raw-update exchange).
 */
export class SimHarness {
  public readonly devices: SimDevice[];
  public readonly scheduler: Scheduler;
  public readonly vaultId: string;

  // In-flight queue per recipient device index
  private readonly inboxes: RawUpdateBundle[][];

  constructor(opts: { deviceCount?: number; seed?: number; vaultId?: string } = {}) {
    const count = opts.deviceCount ?? 3;
    const seed = opts.seed ?? 42;
    this.vaultId = opts.vaultId ?? 'sim-vault-1';
    this.scheduler = new Scheduler(seed);
    this.devices = [];
    this.inboxes = [];

    for (let i = 0; i < count; i++) {
      this.devices.push(
        new SimDevice({
          vaultId: this.vaultId,
          deviceId: `dev-${i + 1}`,
          mainPeer: BigInt(1000 + i + 1),
          seed: seed * 31 + i + 1,
        }),
      );
      this.inboxes.push([]);
    }
  }

  /**
   * Flushes pending updates from `deviceIndex` and enqueues them for all other
   * devices. Returns true if any update was produced.
   */
  flushDevice(deviceIndex: number): boolean {
    const bundle = this.devices[deviceIndex].flushUpdates();
    if (!bundle) {
      return false;
    }
    for (let j = 0; j < this.devices.length; j++) {
      if (j !== deviceIndex) {
        this.inboxes[j].push(bundle);
      }
    }
    return true;
  }

  /**
   * Delivers all queued bundles to `deviceIndex` (optionally shuffled by
   * `scheduler` to test out-of-order delivery).
   */
  async deliverTo(deviceIndex: number, shuffle = false): Promise<boolean> {
    const queue = this.inboxes[deviceIndex];
    if (queue.length === 0) {
      return false;
    }
    const toDeliver = shuffle ? this.scheduler.shuffle(queue) : [...queue];
    this.inboxes[deviceIndex] = [];
    for (const bundle of toDeliver) {
      await this.devices[deviceIndex].receiveUpdates(bundle);
    }
    return true;
  }

  /**
   * Runs reopen (if requested), flushes, and delivers updates across all
   * devices until 3 consecutive idle rounds pass (quiescence).
   */
  async converge(opts: { shuffleDelivery?: boolean } = {}): Promise<void> {
    let idleRounds = 0;
    let safety = 0;
    while (idleRounds < 3) {
      safety += 1;
      if (safety > 50) {
        throw new Error('Simulation failed to converge within 50 rounds');
      }
      let activity = false;

      for (let i = 0; i < this.devices.length; i++) {
        if (this.flushDevice(i)) {
          activity = true;
        }
      }

      const order = opts.shuffleDelivery
        ? this.scheduler.shuffle(this.devices.map((_, idx) => idx))
        : this.devices.map((_, idx) => idx);

      for (const idx of order) {
        if (await this.deliverTo(idx, opts.shuffleDelivery ?? false)) {
          activity = true;
        }
      }

      idleRounds = activity ? 0 : idleRounds + 1;
    }
  }

  /**
   * Asserts that all devices have identical view paths, zero `(Conflict` paths,
   * identical disk content hashes, and (optionally) zero lost inserted tokens.
   */
  async assertConverged(expectedTokensByDoc?: Map<string, string[]>): Promise<void> {
    const refDevice = this.devices[0];
    const refPaths = Array.from(refDevice.view.entries.keys()).sort();
    const refHashes = await refDevice.diskContentHashes();

    // No conflict files anywhere
    for (const p of refPaths) {
      expect(p).not.toContain('(Conflict');
    }

    for (let i = 1; i < this.devices.length; i++) {
      const dev = this.devices[i];
      const paths = Array.from(dev.view.entries.keys()).sort();
      expect(paths).toEqual(refPaths);

      const hashes = await dev.diskContentHashes();
      for (const p of refPaths) {
        expect(hashes.get(p)).toBe(refHashes.get(p));
      }
    }

    // Verify no lost inserted text for all surviving visible docs
    if (expectedTokensByDoc) {
      for (const entry of refDevice.view.entries.values()) {
        const tokens = expectedTokensByDoc.get(entry.docId);
        if (!tokens || tokens.length === 0) {
          continue;
        }
        const text = await refDevice.readText(entry.diskPath);
        expect(text).not.toBeNull();
        for (const token of tokens) {
          expect(text!).toContain(token);
        }
      }
    }
  }

  async close(): Promise<void> {
    for (const dev of this.devices) {
      await dev.close();
    }
  }
}

export class SimVirtualClock implements Clock {
  private current: number;

  constructor(startMs = 1_700_000_000_000) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += Math.max(0, ms);
  }

  setTimeout(_fn: () => void, _ms: number): unknown {
    return 0;
  }

  clearTimeout(_handle: unknown): void {
    // no-op
  }
}

/**
 * M0 fault-injected multi-device simulation harness over a shared
 * `InMemoryObjectStore`. Drives signed envelope batch writes and polls under
 * dropped requests, reordered/duplicated list results, and delayed visibility.
 */
export class EnvelopeSimHarness {
  public readonly devices: EnvelopeSimDevice[];
  public readonly store: InMemoryObjectStore;
  public readonly scheduler: Scheduler;
  public readonly clock: SimVirtualClock;
  public readonly vaultId: string;

  private maxObservedDelayMs = 0;

  constructor(opts: { deviceCount?: number; seed?: number; vaultId?: string } = {}) {
    const count = opts.deviceCount ?? 3;
    const seed = opts.seed ?? 42;
    this.vaultId = opts.vaultId ?? 'sim-envelope-vault';
    this.scheduler = new Scheduler(seed);
    this.clock = new SimVirtualClock();
    this.store = new InMemoryObjectStore({ now: () => this.clock.now() });
    this.devices = [];

    for (let i = 0; i < count; i++) {
      this.devices.push(
        new EnvelopeSimDevice({
          vaultId: this.vaultId,
          seed: seed * 97 + i + 1,
          store: this.store,
          clock: this.clock,
        }),
      );
    }
  }

  /**
   * Interleaves random signed batch writes, outbox retries, polls, clock
   * advances, and injected `InMemoryObjectStore` faults.
   * Returns a map of every written batch `key -> payloadSha256Hex`.
   */
  async runFaultyWorkload(
    steps: number,
    faultConfig: FaultInjectionConfig = {},
  ): Promise<Map<string, string>> {
    const written = new Map<string, string>();
    const encoder = new TextEncoder();

    for (let step = 0; step < steps; step++) {
      const injected = this.scheduler.injectStoreFaults(this.store, faultConfig);
      if (injected.visibilityDelayMs > this.maxObservedDelayMs) {
        this.maxObservedDelayMs = injected.visibilityDelayMs;
      }

      const devIdx = this.scheduler.int(0, this.devices.length - 1);
      const action = this.scheduler.int(0, 3);

      if (action === 0 || action === 1) {
        const payload = encoder.encode(`step-${step}-dev-${devIdx}-${this.scheduler.int(0, 99999)}`);
        const { key, payloadHash } = await this.devices[devIdx].writeBatch(payload);
        written.set(key, payloadHash);
      } else if (action === 2) {
        await this.devices[devIdx].flushOutbox();
      } else {
        await this.devices[devIdx].poll();
      }

      // Advance virtual clock stochastically so delayed objects gradually appear
      this.clock.advance(this.scheduler.int(0, 200));
    }

    return written;
  }

  /**
   * Polls and flushes across all devices until no device changes for 3
   * consecutive rounds (and all outboxes are drained), then asserts that every
   * device holds the exact same set of verified batches.
   */
  async converge(opts: { maxRounds?: number; expectedBatches?: Map<string, string> } = {}): Promise<void> {
    const maxRounds = opts.maxRounds ?? 100;

    // Advance virtual clock past any pending visibility delay so all uploaded
    // objects become visible while keeping list reorder/duplication faults intact.
    this.store.delayVisibility(0);
    this.clock.advance(this.maxObservedDelayMs + 1_000);

    let idleRounds = 0;
    let round = 0;

    while (idleRounds < 3) {
      round += 1;
      if (round > maxRounds) {
        throw new Error(`EnvelopeSimHarness failed to converge within ${maxRounds} rounds`);
      }

      let activity = false;
      const order = this.scheduler.shuffle(this.devices.map((_, idx) => idx));

      for (const idx of order) {
        if (await this.devices[idx].flushOutbox()) {
          activity = true;
        }
        if (await this.devices[idx].poll()) {
          activity = true;
        }
        if ((await this.devices[idx].pendingOutboxCount()) > 0) {
          activity = true;
        }
      }

      idleRounds = activity ? 0 : idleRounds + 1;
    }

    this.assertConverged(opts.expectedBatches);
  }

  assertConverged(expectedBatches?: Map<string, string>): void {
    const ref = this.devices[0].verifiedBatchSnapshot();

    for (let i = 1; i < this.devices.length; i++) {
      expect(this.devices[i].verifiedBatchSnapshot()).toEqual(ref);
    }

    if (expectedBatches) {
      const expected = Array.from(expectedBatches.entries()).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      expect(ref).toEqual(expected);
    }
  }
}
