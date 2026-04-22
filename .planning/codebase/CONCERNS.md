# Technical Concerns

## Known Issues & Debt
- **Server Restart**: Reliability issues with restarting the LAN server after failure.
- **Retry Logic**: Constant frequency retries on connection failure; needs transition to exponential backoff.
- **MQTT Data Volume**: Currently MQTT carries binary/CRDT data; should be refactored to signaling-only for better performance.
- **Server Discovery**: Client lack of a manual "Find Server" option when in backoff state.

## Fragile Areas
- **Initialization Sequence**: The multi-stage boot sequence is sensitive to race conditions if services start I/O before storage is fully ready.
- **Conflict Resolution**: Path collisions (e.g., renaming a file on both sides) require robust semantic handling to avoid data loss.

## Performance
- **Network Churn**: Large vaults can trigger significant manifest exchange traffic; optimization of the "Note Manifest Handshake" is ongoing.
- **Large Binaries**: Syncing large attachments over P2P can be slow and resource-intensive.

## Security
- **Secret Key**: Security relies on a manually shared secret key; no built-in key rotation or multi-factor auth.

---
*Last updated: 2026-04-22*
