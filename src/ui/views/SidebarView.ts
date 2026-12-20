import { ItemView, WorkspaceLeaf } from 'obsidian';
import type P2PSyncPlugin from '../../main';
import { logger } from '../../utils/logger';
import SidebarContent from '../components/SidebarContent.svelte';
import SidebarTabs from '../components/SidebarTabs.svelte';

export const VIEW_TYPE_P2P_SIDEBAR = 'p2p-sidebar-view';

export class P2PSidebarView extends ItemView {
  private tabsComponent?: SidebarTabs;
  private contentComponent?: SidebarContent;
  private activeTab = 'sync';

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: P2PSyncPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_P2P_SIDEBAR;
  }

  getDisplayText(): string {
    return 'P2P Sync';
  }

  getIcon(): string {
    return 'refresh-cw';
  }

  setActiveTab(tab: 'sync' | 'history'): void {
    this.activeTab = tab;
    this.tabsComponent?.$set({ activeTab: tab });
    this.contentComponent?.$set({ activeTab: tab });
  }

  async onOpen(): Promise<void> {
    const container = this.contentEl;
    container.empty();

    try {
      this.containerEl.style.display = 'flex';
      this.containerEl.style.flexDirection = 'column';

      this.tabsComponent = new SidebarTabs({
        target: this.containerEl,
        anchor: container,
        props: { activeTab: this.activeTab },
      });

      this.tabsComponent.$on('tabChange', (event: CustomEvent<string>) => {
        const nextTab = event.detail === 'history' ? 'history' : 'sync';
        this.setActiveTab(nextTab);
        if (nextTab === 'history') {
          void this.plugin.refreshHistory();
        }
      });

      container.style.display = 'flex';
      container.style.flexDirection = 'column';
      container.style.overflow = 'hidden';
      container.style.flex = '1';

      this.contentComponent = new SidebarContent({
        target: container,
        props: {
          plugin: this.plugin,
          activeTab: this.activeTab,
        },
      });
    } catch (e) {
      logger.error('Failed to mount P2P Sidebar components', {
        error: e instanceof Error ? e.message : String(e),
      });
      container.setText('Failed to load P2P Sidebar.');
    }
  }

  async onClose(): Promise<void> {
    if (this.tabsComponent) {
      this.tabsComponent.$destroy();
      this.tabsComponent = undefined;
    }
    if (this.contentComponent) {
      this.contentComponent.$destroy();
      this.contentComponent = undefined;
    }
  }
}
