import { P2PSettings } from '../../settings';
import { logger } from '../../utils/logger';
// @ts-ignore
import { createStrategy as strategy, selfId } from '@trystero-p2p/core';

export { selfId };

let activeSocketProxy: any = null;

export function closeLocalSocket() {
    if (activeSocketProxy) {
        logger.info('[Trystero Local] Closing active socket proxy.');
        try {
            activeSocketProxy.close();
        } catch (e) {
            logger.error('[Trystero Local] Error closing active socket proxy', e);
        }
        activeSocketProxy = null;
    }
    resetStrategy();
}

// Define the shape of our signaling messages
interface SignalMessage {
    type: 'subscribe' | 'unsubscribe' | 'publish' | 'ping' | 'pong';
    topics?: string[];
    topic?: string;
    [key: string]: any;
}

const createStrategy = () => strategy({
    // 1. Initialize connection to the signaling server
    init: (config: { appId: string, settings: P2PSettings, password?: string, clientUrl?: string }) => {
        return new Promise((resolve, reject) => {
            closeLocalSocket();

            const { settings, clientUrl, password } = config;
            const url = clientUrl || settings.discoveredLocalAddress || `ws://localhost:${settings.localSyncPort || 3030}`;
            logger.info(`[Trystero Local] Connecting to ${url}`);

            const messageQueue: any[] = [];
            const activeSubscriptions = new Set<string>(); // Track active subscriptions

            const socketProxy = {
                url: url,
                readyState: 0 as number, // 0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED
                send: (data: any) => {
                    const parsed = typeof data === 'string' ? JSON.parse(data) : data;

                    // Track subscriptions from outgoing messages
                    if (parsed && parsed.type === 'subscribe' && Array.isArray(parsed.topics)) {
                        parsed.topics.forEach((t: string) => activeSubscriptions.add(t));
                        // Don't queue subscribe messages, we handle them on 'open' via activeSubscriptions
                        if (internalWs && internalWs.readyState === 1) { // 1=OPEN
                            internalWs.send(typeof data === 'string' ? data : JSON.stringify(data));
                        }
                        return;
                    }
                    if (parsed && parsed.type === 'unsubscribe' && Array.isArray(parsed.topics)) {
                        parsed.topics.forEach((t: string) => activeSubscriptions.delete(t));
                        // Don't queue unsubscribe messages. If we aren't connected, we are already unsubscribed.
                        if (internalWs && internalWs.readyState === 1) { // 1=OPEN
                            internalWs.send(typeof data === 'string' ? data : JSON.stringify(data));
                        }
                        return;
                    }

                    if (internalWs && internalWs.readyState === 1) { // 1=OPEN
                        internalWs.send(typeof data === 'string' ? data : JSON.stringify(data));
                    } else {
                        // Queue only data/signaling messages
                        messageQueue.push(data);
                    }
                },
                close: () => {
                    logger.info('[Trystero Local] Manual close initiated via proxy.');
                    manualClose = true;
                    if (internalWs) internalWs.close();
                    if (activeSocketProxy === socketProxy) {
                        activeSocketProxy = null;
                    }
                },
                addEventListener: (type: string, listener: any) => {
                    if (!listeners[type]) listeners[type] = [];
                    listeners[type].push(listener);
                },
                removeEventListener: (type: string, listener: any) => {
                    if (!listeners[type]) return;
                    listeners[type] = listeners[type].filter((l: any) => l !== listener);
                }
            };

            activeSocketProxy = socketProxy;

            const listeners: { [key: string]: any[] } = {};
            let internalWs: WebSocket | null = null;
            let manualClose = false;
            let reconnectParams = { attempts: 0, delay: 1000, maxDelay: 10000 };

            const connect = () => {
                if (manualClose) return;

                try {
                    logger.trace(`[Trystero Local] WebSocket Connecting to ${url}...`);
                    internalWs = new WebSocket(url);
                    socketProxy.readyState = 0; // CONNECTING
                    emitSignalingStatus('connecting');

                    internalWs.addEventListener('open', () => {
                        logger.info(`[Trystero Local] WebSocket Connected to ${url}`);
                        socketProxy.readyState = 1; // OPEN
                        reconnectParams.attempts = 0;
                        reconnectParams.delay = 1000;
                        emitSignalingStatus('connected');

                        // 1. Resend active subscriptions (Critical for re-connect)
                        if (activeSubscriptions.size > 0) {
                            logger.trace(`[Trystero Local] Restoring ${activeSubscriptions.size} subscriptions`);
                            const topics = Array.from(activeSubscriptions);
                            internalWs?.send(JSON.stringify({ type: 'subscribe', topics }));
                        }

                        // 2. Flush queue
                        while (messageQueue.length > 0) {
                            const data = messageQueue.shift();
                            logger.trace(`[Trystero Local] Flushing queued message`, data);
                            internalWs?.send(typeof data === 'string' ? data : JSON.stringify(data));
                        }

                        // Notify listeners
                        (listeners['open'] || []).forEach(l => l({}));
                    });

                    internalWs.addEventListener('message', (event) => {
                        logger.trace(`[Trystero Local] Message received`, event.data);
                        (listeners['message'] || []).forEach(l => l(event));
                    });

                    internalWs.addEventListener('close', (event) => {
                        if (manualClose) {
                            logger.info('[Trystero Local] WebSocket closed (manual).');
                            emitSignalingStatus('idle');
                            return;
                        }
                        socketProxy.readyState = 3; // CLOSED
                        logger.warn(`[Trystero Local] WebSocket closed for ${url}. Code: ${event.code}, Reason: ${event.reason || 'None'}`);
                        emitSignalingStatus('error');
                        scheduleReconnect();
                    });

                    internalWs.addEventListener('error', (e: any) => {
                        if (!manualClose) {
                            const errMsg = e?.message || e?.type || 'Connection error';
                            logger.error(`[Trystero Local] WebSocket error for ${url}: ${errMsg}`);
                            emitSignalingStatus('error');
                        }
                    });

                } catch (e) {
                    if (!manualClose) {
                        logger.error(`[Trystero Local] Connection failed for ${url}`, e);
                        emitSignalingStatus('error');
                        scheduleReconnect();
                    }
                }
            };

            const emitSignalingStatus = (status: string) => {
                (listeners['signaling-status'] || []).forEach(l => l(status));
            };

            const scheduleReconnect = () => {
                if (manualClose) return;
                const timeout = Math.min(reconnectParams.delay * Math.pow(1.5, reconnectParams.attempts), reconnectParams.maxDelay);
                logger.debug(`[Trystero Local] Reconnecting to ${url} in ${timeout}ms...`);
                setTimeout(() => {
                    if (manualClose) return;
                    reconnectParams.attempts++;
                    connect();
                }, timeout);
            }

            // Initial connect
            connect();

            resolve(socketProxy);
        });
    },

    // 2. Subscribe to topics (root room topic and our own topic)
    subscribe: (ws: WebSocket, rootTopic: string, selfTopic: string, onMessage: (topic: string, data: any, signalPeer: (targetTopic: string, signalData: any) => void) => void, getOffers: (n: number) => Promise<any[]>) => {

        logger.debug(`[Trystero Local] Subscribing to topics: ${rootTopic}, ${selfTopic}`);
        // Send subscribe message
        const send = (msg: SignalMessage) => ws.send(JSON.stringify(msg));

        send({ type: 'subscribe', topics: [rootTopic, selfTopic] });

        const handler = (event: MessageEvent) => {
            try {
                const msg = JSON.parse(event.data);

                if (msg.type === 'publish' && msg.topic) {
                    if (msg.topic === rootTopic || msg.topic === selfTopic) {
                        // Ignore messages from ourselves (loopback filter)
                        if (msg.sender === selfId) return;
                        
                        // Extra guard for announce messages that might contain our own ID in the data payload
                        if (msg.data && msg.data.peerId === selfId) {
                            logger.debug('[Trystero Local] Loopback announce detected in data payload, ignoring.');
                            return;
                        }

                        if (msg.data) {
                            let finalData = msg.data;
                            if (msg.data && typeof msg.data === 'object' && msg.data.__bin) {
                                finalData = new Uint8Array(msg.data.data);
                            }

                            // Trystero expects signalPeer to be a FUNCTION: (targetTopic, data) => void
                            // It calls signalPeer(topic, data) to send WebRTC offer/answer back
                            // to a specific peer's topic via the signaling server.
                            const signalPeer = (targetTopic: string, signalData: any) => {
                                if (ws.readyState === 1) {
                                    ws.send(JSON.stringify({
                                        type: 'publish',
                                        topic: targetTopic,
                                        sender: selfId,
                                        data: signalData
                                    }));
                                }
                            };

                            onMessage(msg.topic, finalData, signalPeer);
                        }
                    }
                }
            } catch (e) {
                logger.error('[Trystero Local] Failed to parse message', e);
            }
        };

        ws.addEventListener('message', handler);

        // Return unsubscribe function
        return () => {
            logger.debug(`[Trystero Local] Unsubscribing from topics: ${rootTopic}, ${selfTopic}`);
            if (ws.readyState === 1) {
                try {
                    send({ type: 'unsubscribe', topics: [rootTopic, selfTopic] });
                } catch { }
            }
            ws.removeEventListener('message', handler);
            // DESIGN DECISION: We DO NOT close the socket here. 
            // Trystero calls this when cleaning up topics, but the socket might be shared or needed for reconnection logic.
            // The socket is only closed via socketProxy.close() or leave().
        };
    },

    // 3. Announce presence
    // Trystero calls: announce(relay, rootTopic, selfTopic)
    // The data must be a JSON string matching {peerId, offer?, answer?} shape,
    // because strategy.js parses it via fromJson(msg) on line 119-120.
    announce: (ws: WebSocket, rootTopic: string, selfTopic: string) => {
        ws.send(JSON.stringify({
            type: 'publish',
            topic: rootTopic,
            sender: selfId,
            data: { peerId: selfId }
        }));
    }
});

let currentStrategy = createStrategy();

export const joinRoom = (...args: any[]) => {
    return (currentStrategy as any)(...args);
};

const resetStrategy = () => {
    logger.info('[Trystero Local] Resetting strategy instance');
    currentStrategy = createStrategy();
};

