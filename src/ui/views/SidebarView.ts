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
        
        logger.debug('[SidebarView] onOpen called (non-blocking)');

        // Show loading state immediately
        const loadingEl = container.createEl('div', { cls: 'p2p-loading' });
        loadingEl.createEl('span', { text: 'Booting Synchronization Engine...' });
        loadingEl.style.display = 'flex';
        loadingEl.style.flexDirection = 'column';
        loadingEl.style.alignItems = 'center';
        loadingEl.style.justifyContent = 'center';
        loadingEl.style.height = '100%';
        loadingEl.style.color = 'var(--text-muted)';

        // Start initialization without awaiting it, so Obsidian can finish layout restoration
        this.initializeView(loadingEl);
    }

    private async initializeView(loadingEl: HTMLElement) {
        const container = this.contentEl;
        
        try {
            // WAIT FOR THE SYSTEM TO HYDRATE AND RECONCILE
            // This now runs in the background and won't block Obsidian's onLayoutReady
            const isReady = this.plugin.bootstrapper ? 
                await this.plugin.bootstrapper.waitUntilReady() : false;

            if (!isReady) {
                loadingEl.setText('Failed to initialize P2P Engine. Check logs.');
                return; 
            }

            logger.info('[SidebarView] P2P Engine ready, mounting components');
            
            loadingEl.remove();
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
