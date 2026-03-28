import { ItemView, WorkspaceLeaf } from 'obsidian';
import Sidebar from './Sidebar.svelte';
import { docStore, loroState } from './loroStore';
import type P2PSyncPlugin from '../main';

export const VIEW_TYPE_P2P_SIDEBAR = "p2p-sidebar-view";

export class P2PSidebarView extends ItemView {
    component: Sidebar;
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
        // Mount Svelte component
        this.component = new Sidebar({
            target: this.contentEl,
            props: { plugin: this.plugin }
        });
    }

    async onClose() {
        this.component.$destroy();
    }
}
