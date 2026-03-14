import { requestUrl } from 'obsidian';

/**
 * Polyfill for `fetch` that uses Obsidian's `requestUrl` API.
 * This completely bypasses browser CORS restrictions by routing the
 * HTTP request through the Electron (Node.js) runtime beneath Obsidian.
 */
export const obsidianFetch = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const reqUrl = typeof url === 'string' ? url : (url as URL).toString();
    
    // Headers processing
    const headers: Record<string, string> = {};
    if (init?.headers) {
        if (init.headers instanceof Headers) {
            init.headers.forEach((value, key) => { headers[key] = value; });
        } else if (Array.isArray(init.headers)) {
            for (const [key, value] of init.headers) { headers[key] = value; }
        } else {
            Object.assign(headers, init.headers);
        }
    }

    // Body processing
    let body: string | ArrayBuffer | undefined = undefined;
    if (init?.body) {
        if (typeof init.body === 'string') {
            body = init.body;
        } else if (init.body instanceof ArrayBuffer) {
            body = init.body;
        } else if (init.body instanceof Uint8Array) {
            // requestUrl specifically needs ArrayBuffer, not typed arrays directly.
            // slice it from the underlying ArrayBuffer
            body = init.body.buffer.slice(init.body.byteOffset, init.body.byteOffset + init.body.byteLength) as ArrayBuffer;
        } else if (init.body instanceof Blob) {
            body = await init.body.arrayBuffer();
        } else if (typeof (init.body as any).arrayBuffer === 'function') {
            body = await (init.body as any).arrayBuffer();
        } else {
            throw new Error(`Unsupported body type for Obsidian requestUrl: ${Object.prototype.toString.call(init.body)}`);
        }
    }

    try {
        const response = await requestUrl({
            url: reqUrl,
            method: init?.method || 'GET',
            headers: headers,
            body: body,
            throw: false // Don't throw on error status codes (4xx/5xx) so we can return a normal Response object
        });

        return new Response(response.arrayBuffer, {
            status: response.status,
            headers: response.headers as HeadersInit
        });
    } catch (e: any) {
        // network level errors
        throw new TypeError(`obsidianFetch network failed: ${e.message}`);
    }
};
