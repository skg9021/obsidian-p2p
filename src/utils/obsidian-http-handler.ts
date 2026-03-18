import { requestUrl, RequestUrlParam } from 'obsidian';
import { HttpResponse } from '@smithy/protocol-http';
import { buildQueryString } from '@smithy/querystring-builder';

/**
 * AWS SDK HttpHandler that uses Obsidian's native requestUrl API.
 * Bypasses browser CORS constraints while working cleanly within the Electron sandbox.
 */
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

        // Prepare body for requestUrl (must be string or strict ArrayBuffer)
        let requestBody: string | ArrayBuffer | undefined = undefined;
        let contentType: string | undefined = undefined;

        if (method !== "GET" && method !== "HEAD" && request.body) {
            if (typeof request.body === 'string') {
                requestBody = request.body;
            } else if (request.body instanceof Uint8Array) {
                // To avoid IPC serialization issues, create a fresh ArrayBuffer
                const newBuffer = new ArrayBuffer(request.body.byteLength);
                new Uint8Array(newBuffer).set(request.body);
                requestBody = newBuffer;
            } else if (request.body instanceof ArrayBuffer) {
                requestBody = request.body;
            } else if (request.body.buffer instanceof ArrayBuffer) {
                const arr = new Uint8Array(request.body.buffer, request.body.byteOffset, request.body.byteLength);
                const newBuffer = new ArrayBuffer(arr.byteLength);
                new Uint8Array(newBuffer).set(arr);
                requestBody = newBuffer;
            } else if (typeof request.body.arrayBuffer === 'function') {
                const ab = await request.body.arrayBuffer();
                requestBody = ab;
            }
        }

        // Chromium's network stack throws net::ERR_INVALID_ARGUMENT if we explicitly
        // provide certain controlled headers like Content-Length or Host. 
        // We strip them and let Chromium auto-calculate them. The AWS signature will
        // still match because Chromium calculates the exact same values AWS expects.
        const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'expect', 'transfer-encoding']);
        const headers: Record<string, string> = {};
        
        for (const [key, value] of Object.entries(request.headers || {})) {
            const lowerKey = key.toLowerCase();
            if (!FORBIDDEN_HEADERS.has(lowerKey)) {
                headers[key] = value as string;
            }
            if (lowerKey === 'content-type') {
                contentType = value as string;
            }
        }

        const requestParams: RequestUrlParam = {
            url,
            method,
            headers,
            throw: false
        };

        if (requestBody !== undefined) {
            requestParams.body = requestBody;
        }
        if (contentType !== undefined) {
            requestParams.contentType = contentType;
        }

        try {
            const res = await requestUrl(requestParams);

            const responseHeaders: Record<string, string> = {};
            for (const [key, value] of Object.entries(res.headers || {})) {
                responseHeaders[key.toLowerCase()] = String(value);
            }

            // AWS SDK expects the response body to be a Web Stream (ReadableStream) or Blob.
            // requestUrl gives us an ArrayBuffer. Wrap it in a ReadableStream.
            const streamBody = new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array(res.arrayBuffer));
                    controller.close();
                }
            });

            return {
                response: new HttpResponse({
                    headers: responseHeaders,
                    statusCode: res.status,
                    body: streamBody,
                }),
            };
        } catch (error: any) {
            throw new Error(`requestUrl network error: ${error.message}`);
        }
    }
}
