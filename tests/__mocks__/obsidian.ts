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
    metadataCache: any;
    private localStorageData: Map<string, unknown> = new Map();
    constructor() {
        const files = new Map<string, Uint8Array | string>();
        this.vault = {
            on: () => { },
            read: () => Promise.resolve(''),
            modify: () => Promise.resolve(),
            create: () => Promise.resolve(),
            createFolder: () => Promise.resolve(),
            getAbstractFileByPath: (): any => null,
            getMarkdownFiles: (): any[] => [],
            adapter: {
                exists: async (path: string) => files.has(path),
                read: async (path: string) => {
                    const v = files.get(path);
                    if (typeof v === 'string') return v;
                    if (v instanceof Uint8Array) return new TextDecoder().decode(v);
                    throw new Error(`File not found: ${path}`);
                },
                readBinary: async (path: string) => {
                    const v = files.get(path);
                    if (v instanceof Uint8Array) {
                        return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
                    }
                    if (typeof v === 'string') {
                        return new TextEncoder().encode(v).buffer;
                    }
                    throw new Error(`File not found: ${path}`);
                },
                write: async (path: string, data: string) => { files.set(path, data); },
                writeBinary: async (path: string, data: ArrayBuffer) => {
                    files.set(path, new Uint8Array(data));
                },
                remove: async (path: string) => { files.delete(path); },
                rename: async (from: string, to: string) => {
                    const v = files.get(from);
                    if (v !== undefined) {
                        files.set(to, v);
                        files.delete(from);
                    }
                },
                mkdir: async () => { },
                stat: async (path: string) => {
                    const v = files.get(path);
                    if (v === undefined) return null;
                    const size = typeof v === 'string' ? v.length : v.byteLength;
                    return { type: 'file', ctime: 0, mtime: Date.now(), size };
                },
                list: async () => ({ files: Array.from(files.keys()), folders: [] }),
            },
        };
        this.workspace = {
            onLayoutReady: (cb: any) => cb(),
            getActiveFile: () => null,
        };
        this.metadataCache = {
            getFileCache: (): any => null,
        };
    }
    loadLocalStorage(key: string): any | null {
        return this.localStorageData.has(key) ? this.localStorageData.get(key) : null;
    }
    saveLocalStorage(key: string, data: unknown | null): void {
        if (data === null) {
            this.localStorageData.delete(key);
        } else {
            this.localStorageData.set(key, data);
        }
    }
}

export interface RequestUrlParam {
    url: string;
    method?: string;
    contentType?: string;
    body?: string | ArrayBuffer;
    headers?: Record<string, string>;
    throw?: boolean;
}

export interface RequestUrlResponse {
    status: number;
    headers: Record<string, string>;
    arrayBuffer: ArrayBuffer;
    json: any;
    text: string;
}

const defaultRequestUrl = async (_request: RequestUrlParam | string): Promise<RequestUrlResponse> => ({
    status: 200,
    headers: {},
    arrayBuffer: new ArrayBuffer(0),
    json: null,
    text: '',
});

export const requestUrl: (request: RequestUrlParam | string) => Promise<RequestUrlResponse> =
    typeof jest !== 'undefined' ? jest.fn(defaultRequestUrl) : defaultRequestUrl;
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
