import SidebarTabs from '../components/SidebarTabs.svelte';
import SidebarContent from '../components/SidebarContent.svelte';
import { ItemView, WorkspaceLeaf } from 'obsidian';
import { logger } from '../../utils/logger';
import type P2PSyncPlugin from '../../main';

export const VIEW_TYPE_P2P_SIDEBAR = "p2p-sidebar-view";

export class P2PSidebarView extends ItemView {
    tabsComponent: SidebarTabs;
    contentComponent: SidebarContent;
    plugin: P2PSyncPlugin;
    activeTab: string = "sync";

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
        const isReady = this.plugin.bootstrapper ? 
            await this.plugin.bootstrapper.waitUntilReady() : false;

        if (!isReady) {
            loadingEl.setText('Failed to initialize P2P Engine. Check logs.');
            return; 
        }
        
        try {
            container.empty();
            
            // Set up the container layout
            this.containerEl.style.display = 'flex';
            this.containerEl.style.flexDirection = 'column';
            
            // 1. Mount Tabs outside view-content (anchored before it)
            this.tabsComponent = new SidebarTabs({
                target: this.containerEl,
                anchor: container,
                props: { activeTab: this.activeTab }
            });

            this.tabsComponent.$on('tabChange', (event: CustomEvent<string>) => {
                this.activeTab = event.detail;
                this.tabsComponent.$set({ activeTab: this.activeTab });
                this.contentComponent.$set({ activeTab: this.activeTab });
            });

            // 2. Mount Content inside view-content
            // Ensure view-content is a flex container for its children
            container.style.display = 'flex';
            container.style.flexDirection = 'column';
            container.style.overflow = 'hidden';
            container.style.flex = '1';

            this.contentComponent = new SidebarContent({
                target: container,
                props: { 
                    plugin: this.plugin,
                    activeTab: this.activeTab
                }
            });

        } catch (e) {
            logger.error('Failed to load P2P Sidebar components', e);
            loadingEl.setText('Failed to load P2P Sidebar.');
        }
    }

    async onClose() {
        if (this.tabsComponent) {
            this.tabsComponent.$destroy();
        }
        if (this.contentComponent) {
            this.contentComponent.$destroy();
        }
    }
}
