import { requestUrl } from 'obsidian';
import { HttpResponse } from '@smithy/protocol-http';
import { buildQueryString } from '@smithy/querystring-builder';

export class ObsidianHttpHandler {
    constructor() {}

    destroy() {}

    async handle(request: any, options: any = {}): Promise<{ response: any }> {
        let path = request.path;
        
        const queryString = request.query ? buildQueryString(request.query) : '';
        if (queryString) {
            path += `?${queryString}`;
        }
        if (request.fragment) {
            path += `#${request.fragment}`;
        }
        let auth = "";
        if (request.username != null || request.password != null) {
            const username = request.username ?? "";
            const password = request.password ?? "";
            auth = `${username}:${password}@`;
        }
        const { port, method } = request;
        const url = `${request.protocol}//${auth}${request.hostname}${port ? `:${port}` : ""}${path}`;

        // Prepare body
        let body: string | ArrayBuffer | undefined = undefined;
        if (method !== "GET" && method !== "HEAD" && request.body) {
            console.log("[ObsidianHttpHandler] Incoming AWS body type:", Object.prototype.toString.call(request.body));
            
            if (typeof request.body === 'string') {
                body = request.body;
            } else if (request.body instanceof Uint8Array) {
                // Electron's IPC bridge sometimes chokes on sliced ArrayBuffers. 
                // Creating a totally fresh ArrayBuffer from the TypedArray often fixes ERR_INVALID_ARGUMENT.
                const newBuffer = new ArrayBuffer(request.body.byteLength);
                new Uint8Array(newBuffer).set(request.body);
                body = newBuffer;
            } else if (request.body instanceof ArrayBuffer) {
                body = request.body;
            } else if (request.body.buffer instanceof ArrayBuffer) {
                // Same fresh-buffer trick for other TypedArrays
                const arr = new Uint8Array(request.body.buffer, request.body.byteOffset, request.body.byteLength);
                const newBuffer = new ArrayBuffer(arr.byteLength);
                new Uint8Array(newBuffer).set(arr);
                body = newBuffer;
            } else if (typeof request.body.arrayBuffer === 'function') {
                body = await request.body.arrayBuffer();
            } else {
                console.warn("[ObsidianHttpHandler] Unknown body type", request.body);
            }
            console.log("[ObsidianHttpHandler] Parsed body type for requestUrl:", Object.prototype.toString.call(body));
        }

        // Strip headers that Obsidian's requestUrl manages internally.
        // Passing these causes ERR_INVALID_ARGUMENT or duplicate header conflicts.
        const EXCLUDED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'expect']);
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(request.headers || {})) {
            if (!EXCLUDED_HEADERS.has(key.toLowerCase())) {
                headers[key] = value as string;
            }
        }

        // Set content-length explicitly as a number if we have a body
        let contentLength: number | undefined;
        if (body instanceof ArrayBuffer) {
            contentLength = body.byteLength;
        } else if (typeof body === 'string') {
            contentLength = new TextEncoder().encode(body).byteLength;
        }
        if (contentLength !== undefined) {
            headers['Content-Length'] = String(contentLength);
        }

        console.log("[ObsidianHttpHandler] Request:", method, url, "bodySize:", contentLength, "headers:", JSON.stringify(headers));

        try {
            const res = await requestUrl({
                url,
                method,
                headers,
                body,
                throw: false
            });

            const transformedHeaders: Record<string, string> = {};
            for (const [key, value] of Object.entries(res.headers || {})) {
                transformedHeaders[key.toLowerCase()] = String(value);
            }

            return {
                response: new HttpResponse({
                    headers: transformedHeaders,
                    statusCode: res.status,
                    // AWS SDK expects body to be a stream-like or Uint8Array/Blob
                    body: new Uint8Array(res.arrayBuffer),
                }),
            };
        } catch (error: any) {
            throw new Error(`ObsidianHttpHandler network error: ${error.message}`);
        }
    }
}
