import { Scheduler } from './scheduler';
import { RawUpdateBundle, SimDevice } from './sim-device';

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
