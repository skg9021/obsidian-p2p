import { SystemState, ISystemStateTracker } from './interfaces';
import { logger } from './logger.service';

/**
 * SystemStateTracker: Manages the global initialization state of the plugin.
 * Acts as a single source of truth for the "Phased Bootstrapper" lifecycle.
 * Other services (like SyncOrchestrator) use this to gate operations until the system is ready.
 */
export class SystemStateTracker implements ISystemStateTracker {
    private state: SystemState = SystemState.BOOTING;
    private callbacks: Set<(state: SystemState) => void> = new Set();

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
     * Prevents redundant state changes.
     * 
     * @param state The new SystemState to transition into.
     */
    public setState(state: SystemState): void {
        if (this.state === state) return;
        
        logger.info(`[SystemState] Transition: ${SystemState[this.state]} -> ${SystemState[state]}`);
        this.state = state;
        this.callbacks.forEach(cb => cb(state));
    }

    /**
     * Registers a listener to be called whenever the system state changes.
     * 
     * @param cb Callback function receiving the new SystemState.
     */
    public onStateChange(cb: (state: SystemState) => void): void {
        this.callbacks.add(cb);
    }
}
