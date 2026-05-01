import { SystemState, ISystemStateTracker } from '../interfaces';
import { logger } from '../../utils/logger';

/**
 * SystemStateTracker: Manages the global initialization state of the plugin.
 * Acts as a single source of truth for the "Phased Bootstrapper" lifecycle.
 * Other services (like SyncOrchestrator) use this to gate operations until the system is ready.
 */
export class SystemStateTracker implements ISystemStateTracker {
    private state: SystemState = SystemState.BOOTING;
    private callbacks: Set<(state: SystemState) => void> = new Set();
    
    // Gatekeeping
    private readyPromise: Promise<boolean>;
    private resolveReady!: (success: boolean) => void;

    constructor() {
        this.readyPromise = new Promise((resolve) => {
            this.resolveReady = resolve;
        });
    }

    /**
     * Retrieves the current system state.
     * 
     * @returns The active SystemState enum value.
     */
    public getState(): SystemState {
        return this.state;
    }

    /**
     * Transitions the system to a new state and notifies all registered observers.
     * Resolve the internal readyPromise when state reaches READY.
     * 
     * @param state The new SystemState to transition into.
     */
    public setState(state: SystemState): void {
        if (this.state === state) return;
        
        logger.info(`[SystemState] Transition: ${SystemState[this.state]} -> ${SystemState[state]}`);
        this.state = state;
        this.callbacks.forEach(cb => cb(state));

        // Resolve the gatekeeper promise
        if (state === SystemState.READY) {
            this.resolveReady(true);
        } else if (state === SystemState.BOOTING && this.resolveReady) {
            // If we reset to booting (e.g. fatal error), resolve as false to unblock waiters with error
            this.resolveReady(false);
            // Re-create the promise for future boot attempts
            this.readyPromise = new Promise((resolve) => {
                this.resolveReady = resolve;
            });
        }
    }

    /**
     * Registers a listener to be called whenever the system state changes.
     * 
     * @param cb Callback function receiving the new SystemState.
     */
    public onStateChange(cb: (state: SystemState) => void): void {
        this.callbacks.add(cb);
    }

    /**
     * Yields until the system reaches SystemState.READY.
     * 
     * @returns A promise resolving to true on READY, or false if boot failed.
     */
    public waitUntilReady(): Promise<boolean> {
        if (this.state === SystemState.READY) return Promise.resolve(true);
        return this.readyPromise;
    }

    public destroy(): void {
        this.callbacks.clear();
        if (this.resolveReady) {
            this.resolveReady(false);
        }
    }
}
