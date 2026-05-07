export class Plugin {
    app: any;
    constructor(app: any) {
        this.app = app;
    }
    onload(): Promise<void> { return Promise.resolve(); }
    onunload(): Promise<void> { return Promise.resolve(); }
    addSettingTab(tab: any): void { }
    addStatusBarItem(): any { return { setText: () => { } }; }
    addCommand(cmd: any): void { }
    registerEvent(event: any): void { }
    loadData(): Promise<any> { return Promise.resolve({}); }
    saveData(data: any): Promise<void> { return Promise.resolve(); }
}
export class App {
    vault: any;
    workspace: any;
    constructor() {
        this.vault = {
            on: () => { },
            read: () => Promise.resolve(''),
            modify: () => Promise.resolve(),
            create: () => Promise.resolve(),
            createFolder: () => Promise.resolve(),
            getAbstractFileByPath: (): any => null,
            getMarkdownFiles: (): any[] => [],
        };
        this.workspace = {
            onLayoutReady: (cb: any) => cb(),
            getActiveFile: () => null,
        };
    }
}
export class TFile {
    path: string;
    extension: string;
    stat: { mtime: number, ctime: number, size: number };
    constructor(path: string, extension: string) {
        this.path = path;
        this.extension = extension;
        this.stat = { mtime: Date.now(), ctime: Date.now(), size: 0 };
    }
}
export class TAbstractFile { }
export class Notice {
    constructor(msg: string) { }
}
export const Platform = {
    isMobile: false,
};
export function normalizePath(path: string) { return path; }
export function debounce(func: any, wait: number, immediate: boolean) {
    const f = func as any;
    f.cancel = () => { };
    return f;
}
export class PluginSettingTab {
    app: any;
    plugin: any;
    containerEl: any;
    constructor(app: any, plugin: any) {
        this.app = app;
        this.plugin = plugin;
        this.containerEl = {
            empty: () => { },
            createEl: () => ({ setText: () => { } }),
        };
    }
    display(): void { }
}
export class Setting {
    constructor(containerEl: any) { }
    setName(name: string): this { return this; }
    setDesc(desc: string): this { return this; }
    addText(cb: any): this { cb({ setValue: () => ({ onChange: () => { } }) }); return this; }
    addTextArea(cb: any): this { cb({ setValue: () => { }, inputEl: { style: {} }, onChange: () => { } }); return this; }
    addToggle(cb: any): this { cb({ setValue: () => ({ onChange: () => { } }) }); return this; }
}

export class Events {
    private listeners: Map<string, Array<(...data: any[]) => any>> = new Map();

    on(name: string, callback: (...data: any[]) => any, ctx?: any): any {
        const handlers = this.listeners.get(name) || [];
        handlers.push(callback);
        this.listeners.set(name, handlers);
        return this;
    }

    off(name: string, callback: (...data: any[]) => any): any {
        const handlers = this.listeners.get(name) || [];
        const index = handlers.indexOf(callback);
        if (index > -1) {
            handlers.splice(index, 1);
        }
        return this;
    }

    trigger(name: string, ...data: any[]): void {
        const handlers = this.listeners.get(name) || [];
        handlers.forEach(handler => handler(...data));
    }
}
