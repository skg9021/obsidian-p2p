import { HttpResponse } from '@smithy/protocol-http';
import { buildQueryString } from '@smithy/querystring-builder';

/**
 * AWS SDK HttpHandler that uses Electron's native net.request API.
 * This bypasses browser CORS entirely and avoids Obsidian's requestUrl
 * issues with binary PUT payloads.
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

        // Prepare body as Buffer
        let bodyBuffer: Buffer | undefined = undefined;
        if (method !== "GET" && method !== "HEAD" && request.body) {
            if (typeof request.body === 'string') {
                bodyBuffer = Buffer.from(request.body, 'utf-8');
            } else if (request.body instanceof Uint8Array) {
                bodyBuffer = Buffer.from(request.body);
            } else if (request.body instanceof ArrayBuffer) {
                bodyBuffer = Buffer.from(new Uint8Array(request.body));
            } else if (request.body.buffer instanceof ArrayBuffer) {
                bodyBuffer = Buffer.from(new Uint8Array(request.body.buffer, request.body.byteOffset, request.body.byteLength));
            } else if (typeof request.body.arrayBuffer === 'function') {
                const ab = await request.body.arrayBuffer();
                bodyBuffer = Buffer.from(new Uint8Array(ab));
            }
        }

        // Collect headers, stripping 'host' and 'expect' (Electron sets host, 100-continue not supported)
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(request.headers || {})) {
            const lk = key.toLowerCase();
            if (lk !== 'host' && lk !== 'expect') {
                headers[key] = value as string;
            }
        }

        return new Promise((resolve, reject) => {
            try {
                const { net } = require('electron').remote || require('electron');
                
                const electronRequest = net.request({ url, method });

                // Set headers
                for (const [key, value] of Object.entries(headers)) {
                    try {
                        electronRequest.setHeader(key, value);
                    } catch (e: any) {
                        console.warn(`[ObsidianHttpHandler] Skipping header "${key}":`, e.message);
                    }
                }

                const chunks: Buffer[] = [];
                let statusCode = 0;
                const responseHeaders: Record<string, string> = {};

                electronRequest.on('response', (response: any) => {
                    statusCode = response.statusCode;
                    
                    for (const [key, value] of Object.entries(response.headers || {})) {
                        responseHeaders[key.toLowerCase()] = Array.isArray(value) ? value[0] : String(value);
                    }

                    response.on('data', (chunk: Buffer) => {
                        chunks.push(chunk);
                    });

                    response.on('end', () => {
                        const fullBody = Buffer.concat(chunks);
                        resolve({
                            response: new HttpResponse({
                                headers: responseHeaders,
                                statusCode,
                                body: new Uint8Array(fullBody),
                            }),
                        });
                    });

                    response.on('error', (err: Error) => {
                        reject(new Error(`ObsidianHttpHandler response error: ${err.message}`));
                    });
                });

                electronRequest.on('error', (err: Error) => {
                    reject(new Error(`ObsidianHttpHandler request error: ${err.message}`));
                });

                // Write body if present, then finish
                if (bodyBuffer) {
                    electronRequest.write(bodyBuffer);
                }
                electronRequest.end();

            } catch (e: any) {
                reject(new Error(`ObsidianHttpHandler setup error: ${e.message}`));
            }
        });
    }
}
