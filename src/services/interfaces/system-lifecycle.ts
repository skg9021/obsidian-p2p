/**
 * Implement this interface on any service that needs to participate
 * in the phased initialization sequence managed by the bootstrapper.
 */
export interface ISystemLifecycle {
    /**
     * Phase 1: Infrastructure & Storage
     * Initialize local storage, databases, and structural prerequisites.
     */
    onInfrastructureReady?(): Promise<void> | void;

    /**
     * Phase 2: WASM & CRDT Loading
     * Initialize WASM modules, import snapshots, or set up CRDT handles.
     * @param loroModule The loaded Loro WASM engine (optional).
     */
    onCRDTLoaded?(loroModule?: any): Promise<void> | void;

    /**
     * Phase 3: Local Disk Reconciliation
     * Perform local file system checks and audits before connecting to the network.
     */
    onReconcile?(): Promise<void> | void;

    /**
     * Phase 4: Network Active
     * Connect to peers, remote sync targets, and begin active synchronization.
     */
    onNetworkReady?(): Promise<void> | void;

    /**
     * Called during a clean shutdown or unloading of the plugin.
     * Use this to clear intervals, disconnect providers, and release resources.
     */
    onDestroy?(): void;
}
