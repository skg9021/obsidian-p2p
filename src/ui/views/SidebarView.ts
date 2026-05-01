import { ItemView, WorkspaceLeaf } from 'obsidian';
import { logger } from '../../utils/logger';
import { docStore, loroState } from '../loroStore';
import type P2PSyncPlugin from '../../main';

export const VIEW_TYPE_P2P_SIDEBAR = "p2p-sidebar-view";

export class P2PSidebarView extends ItemView {
    component: any;
    plugin: P2PSyncPlugin;

    constructor(leaf: WorkspaceLeaf, plugin: P2PSyncPlugin) {
        super(leaf);
        this.plugin = plugin;
    }

    getViewType() {
        return VIEW_TYPE_P2P_SIDEBAR;
    }

    getDisplayText() {
        return "P2P Sync History";
    }

    getIcon(): string {
        return "network";
    }

    async onOpen() {
        const container = this.contentEl;
        container.empty();
        
        // Show loading state if plugin is not yet fully initialized or if component is loading
        const loadingEl = container.createEl('div', { cls: 'p2p-loading' });
        loadingEl.createEl('span', { text: 'Booting Synchronization Engine...' });
        loadingEl.style.display = 'flex';
        loadingEl.style.flexDirection = 'column';
        loadingEl.style.alignItems = 'center';
        loadingEl.style.justifyContent = 'center';
        loadingEl.style.height = '100%';
        loadingEl.style.color = 'var(--text-muted)';

        // WAIT FOR THE SYSTEM TO HYDRATE AND RECONCILE
        // If bootstrapper isn't attached yet (very early startup), fallback to waiting if it appears or failing
        const isReady = this.plugin.bootstrapper ? 
            await this.plugin.bootstrapper.waitUntilReady() : false;

        if (!isReady) {
            loadingEl.setText('Failed to initialize P2P Engine. Check logs.');
            return; 
        }
        
        try {
            // Mount Svelte component dynamically ONLY after storage is online
            const { default: Sidebar } = await import('./Sidebar.svelte');
            
            container.empty();
            this.component = new Sidebar({
                target: container,
                props: { plugin: this.plugin }
            });
        } catch (e) {
            logger.error('Failed to load P2P Sidebar component', e);
            loadingEl.setText('Failed to load P2P Sidebar.');
        }
    }

    async onClose() {
        if (this.component) {
            this.component.$destroy();
        }
    }
}
