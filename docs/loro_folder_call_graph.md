```mermaid
graph LR
    %% EXTERNAL CALLERS (Entry Points)
    subgraph PluginCore [main.ts / sync-orchestrator.ts]
        plugin_init[P2PSyncPlugin.initializeP2P]
        orch_sync[SyncOrchestrator.onNoteSync]
    end

    %% INTERNAL SERVICES
    subgraph VaultSyncService [vault-sync.service.ts]
        vss_apply[applyToDisk]
        vss_rename[handleLocalRename]
        vss_delete[handleLocalDelete]
        vss_modify[handleLocalModify]
        vss_getCreate[getOrCreateNode]
        vss_bootstrap[bootstrapGenesisVault]
        vss_audit[auditDisk]
    end

    subgraph TreeIndexService [tree-index.service.ts]
        tis_getPath[getPath]
        tis_getID[getIDByPath]
        tis_getNode[getNodeById]
        tis_find[findNodeByPath]
    end

    subgraph ConflictResolver [conflict-resolver.ts]
        cr_resolve[resolveSemanticConflicts]
    end

    subgraph LoroCore [loro-core.ts]
        lc_init[initialize]
        lc_strID[stringifyID]
    end

    %% EXTERNAL SERVICES (Obsidian)
    subgraph Obsidian [Obsidian API]
        obs_read[vault.read / readBinary]
        obs_write[vault.modify / create]
        obs_fold[vault.createFolder]
        obs_get[vault.getAbstractFileByPath]
        obs_scan[vault.getAllLoadedFiles]
        obs_delete[vault.delete]
    end

    %% EXTERNAL SERVICES (Loro CRDT Library)
    subgraph LoroLib [Loro CRDT Library]
        loro_tree_move[tree.move]
        loro_tree_del[tree.delete]
        loro_tree_create[tree.createNode]
        loro_doc_commit[doc.commit]
        loro_node_isDel[node.isDeleted]
    end

    %% EXTERNAL SERVICES (Infrastructure)
    subgraph NoteBlob [NoteBlobService]
        nbs_hash[computeHash]
        nbs_getDoc[getDoc]
    end

    %% CALL FLOWS (The Orchestration)
    plugin_init -->|Triggers| vss_audit
    orch_sync -->|Triggers| vss_apply
    
    vss_apply -->|Resolve Collision| cr_resolve
    vss_apply -->|Check Folder| obs_get
    vss_apply -->|Read Content| obs_read
    vss_apply -->|Write Changes| obs_write
    
    vss_rename -->|ID Lookup| tis_getID
    vss_rename -->|ID to Str| lc_strID
    vss_rename -->|Move Node| loro_tree_move
    
    vss_delete -->|Delete Node| loro_tree_del
    vss_delete -->|Delete File| obs_delete

    vss_modify -->|Hash Check| nbs_hash
    vss_modify -->|Get Map| nbs_getDoc

    vss_getCreate -->|Create Node| loro_tree_create
    vss_getCreate -->|Fallback Search| tis_find

    vss_bootstrap -->|Full Index| obs_scan
    vss_bootstrap -->|Compute Hash| nbs_hash
    
    vss_audit -->|Path Lookup| tis_getPath
    vss_audit -->|Check Loro State| loro_node_isDel

    cr_resolve -->|Move Children| loro_tree_move
    cr_resolve -->|Cleanup| loro_tree_del

    %% STYLING
    classDef internal fill:#f9f,stroke:#333,stroke-width:2px;
    classDef obsidian fill:#e1f5fe,stroke:#01579b,stroke-width:2px;
    classDef loro fill:#fff9c4,stroke:#fbc02d,stroke-width:2px;
    classDef infra fill:#f1f8e9,stroke:#33691e,stroke-width:2px;

    class VaultSyncService,TreeIndexService,ConflictResolver,LoroCore internal;
    class Obsidian obsidian;
    class LoroLib loro;
    class NoteBlob infra;
    class PluginCore infra;
```