Folder Structure

src/
├── core/                # Pure TypeScript domain logic (Zero dependencies on Obsidian/Trystero)
│   ├── engine/          # SyncEngine (Loro handshake, manifests, sync protocol)
│   ├── reconciler/      # VaultReconciler (Logic for mapping CRDT nodes to files)
│   └── interfaces/      # The contracts: IFileSystem, IDocStorage, INetworkAdapter
│
├── adapters/            # Concrete implementations of the core interfaces
│   ├── obsidian/        # ObsidianFileSystem (Wraps app.vault)
│   ├── storage/         # IndexedDBDocStorage (The persistence layer)
│   └── network/         # TrysteroAdapter (The P2P transport layer)
│
├── ui/                  # Obsidian-specific UI
│   ├── components/      # Svelte components (Sidebar, Health, etc.)
│   └── views/           # Obsidian View wrappers
│
├── bootstrapper.ts      # Composition Root: The ONLY place that wires core to adapters
├── main.ts              # Entry point: Plugin lifecycle, ribbons, and settings
└── styles.css
