```mermaid

sequenceDiagram
    participant LS as local-server.service.ts (Peer A)
    participant Str as local-strategy.ts (Peer B)
    participant TLS as trystero-local-strategy.ts (Peer B)
    participant Lib as Trystero Library (Peer B)

    Note over LS: Peer A is elected Host
    LS->>LS: startServer()
    Note right of LS: WebSocketServer starts on port 8080

    Note over Str: Peer B starts discovery
    Str->>Str: connect(roomName, settings)
    
    Str->>TLS: joinLocalRoom(config, roomName)
    
    TLS->>TLS: strategy.init()
    TLS->>LS: new WebSocket(url)
    LS-->>TLS: Connection Established
    TLS-->>Lib: resolve(socketProxy)

    Note over Lib: Trystero begins room setup
    Lib->>TLS: strategy.subscribe(ws, rootTopic, selfTopic)
    TLS->>LS: socketProxy.send({type: "subscribe", topics: [...]})

    Lib->>TLS: strategy.announce(ws, rootTopic)
    TLS->>LS: socketProxy.send({type: "publish", topic: rootTopic, data: {type: "announce"}})
    
    Note over LS: LS relays announce to Peer A
    LS-->>LS: handleMessage()

    Note over Lib: Signaling Loop (WebRTC Handshake)
    Lib->>TLS: strategy.publish(ws, peerTopic, sdpOffer)
    TLS->>LS: socketProxy.send({type: "publish", topic: peerTopic, data: sdpOffer})
    LS-->>LS: relay to Target Peer
    
    Note over Str: P2P Channel Established
    Str->>Str: new LoroProvider(trysteroRoom)

```