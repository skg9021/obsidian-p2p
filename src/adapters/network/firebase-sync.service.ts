import { MailboxBackend, MailboxDelta } from '../../core/interfaces/mailbox-backend.interface';
import { logger } from '../../core/engine/logger.service';

/**
 * Firebase Realtime Database REST adapter for the MailboxBackend interface.
 *
 * Uses pure HTTP `fetch()` calls to Firebase's REST API instead of the
 * Firebase SDK. This avoids persistent WebSocket connections, reduces
 * bundle size, and aligns with the batched mailbox architecture.
 *
 * REST API: https://firebase.google.com/docs/reference/rest/database
 * Auth API: https://firebase.google.com/docs/reference/rest/auth
 */
export class FirebaseSyncService implements MailboxBackend {
    private baseUrl: string = '';
    private idToken: string = '';
    private vaultId: string = '';

    constructor(
        private projectId: string,
        private apiKey: string,
        private authDomain: string,
        private appId: string,
        private secretKey: string,
        private hashFn: (input: string) => Promise<string>
    ) {}

    async initialize(): Promise<void> {
        if (!this.projectId || !this.apiKey) {
            logger.warn('[FirebaseREST] Credentials not complete. Service disabled.');
            return;
        }

        this.baseUrl = `https://${this.projectId}-default-rtdb.firebaseio.com`;

        // Authenticate anonymously via REST
        try {
            const authResponse = await fetch(
                `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${this.apiKey}`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ returnSecureToken: true }),
                }
            );

            if (!authResponse.ok) {
                const errorText = await authResponse.text();
                throw new Error(`Auth failed (${authResponse.status}): ${errorText}`);
            }

            const authData = await authResponse.json();
            this.idToken = authData.idToken;
            logger.info('[FirebaseREST] Authenticated anonymously via REST');
        } catch (error) {
            logger.error('[FirebaseREST] Failed to authenticate:', error);
            return;
        }

        const roomHash = await this.hashFn(this.secretKey);
        this.vaultId = `vault-${roomHash.substring(0, 16)}`;
        logger.info(`[FirebaseREST] Connected to vault: ${this.vaultId}`);
    }

    async pushDelta(delta: string, peerId: string): Promise<void> {
        if (!this.idToken) return;

        try {
            const url = `${this.baseUrl}/vaults/${this.vaultId}/updates.json?auth=${this.idToken}`;
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    delta,
                    peer: peerId,
                    timestamp: { '.sv': 'timestamp' }, // Firebase server timestamp
                }),
            });

            if (!response.ok) {
                const text = await response.text();
                throw new Error(`Push failed (${response.status}): ${text}`);
            }

            logger.debug(`[FirebaseREST] Pushed delta (${delta.length} chars) from peer ${peerId}`);
        } catch (error) {
            logger.error('[FirebaseREST] Failed to push delta:', error);
        }
    }

    async pullDeltas(sinceId: string | null): Promise<MailboxDelta[]> {
        if (!this.idToken) return [];

        try {
            // Firebase REST: orderBy="$key" to get ordered push keys
            // startAfter to paginate from the last known key
            let url = `${this.baseUrl}/vaults/${this.vaultId}/updates.json?auth=${this.idToken}&orderBy="$key"`;
            if (sinceId) {
                url += `&startAfter="${sinceId}"`;
            }
            url += '&limitToFirst=1000';

            const response = await fetch(url, { method: 'GET' });

            if (!response.ok) {
                const text = await response.text();
                throw new Error(`Pull failed (${response.status}): ${text}`);
            }

            const data = await response.json();
            if (!data || typeof data !== 'object') return [];

            // Convert Firebase object { pushKey: { delta, peer, timestamp } } to MailboxDelta[]
            return Object.entries(data)
                .map(([key, value]: [string, any]) => ({
                    id: key,
                    delta: value.delta || '',
                    peerId: value.peer || 'unknown',
                }))
                .sort((a, b) => a.id.localeCompare(b.id)); // Push keys are chronologically sortable
        } catch (error) {
            logger.error('[FirebaseREST] Failed to pull deltas:', error);
            return [];
        }
    }

    async purge(upToId: string | null): Promise<void> {
        if (!this.idToken) return;

        try {
            if (upToId) {
                // Fetch keys up to the given ID and delete them individually
                const url = `${this.baseUrl}/vaults/${this.vaultId}/updates.json?auth=${this.idToken}&orderBy="$key"&endAt="${upToId}"`;
                const response = await fetch(url, { method: 'GET' });

                if (response.ok) {
                    const data = await response.json();
                    if (data && typeof data === 'object') {
                        const deletePromises = Object.keys(data).map(key =>
                            fetch(`${this.baseUrl}/vaults/${this.vaultId}/updates/${key}.json?auth=${this.idToken}`, {
                                method: 'DELETE',
                            })
                        );
                        await Promise.all(deletePromises);
                        logger.info(`[FirebaseREST] Purged ${Object.keys(data).length} entries up to ${upToId}`);
                    }
                }
            } else {
                // Delete entire updates node
                const url = `${this.baseUrl}/vaults/${this.vaultId}/updates.json?auth=${this.idToken}`;
                await fetch(url, { method: 'DELETE' });
                logger.info('[FirebaseREST] Purged entire updates node');
            }
        } catch (error) {
            logger.error('[FirebaseREST] Failed to purge:', error);
        }
    }

    /**
     * Push a trash event for soft-deleted files.
     */
    async pushTrashEvent(path: string, meta: any, deviceName: string, retentionDays: number): Promise<void> {
        if (!this.idToken) return;

        const ttlMs = retentionDays * 24 * 60 * 60 * 1000;
        const safePath = path.replace(/[\/\.]/g, '-');
        const url = `${this.baseUrl}/vaults/${this.vaultId}/trash_events/${safePath}.json?auth=${this.idToken}`;

        try {
            await fetch(url, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    path,
                    deletedAt: meta.deletedAt || Date.now(),
                    deletedBy: meta.deletedBy || deviceName,
                    expiresAt: Date.now() + ttlMs,
                }),
            });
        } catch (error) {
            logger.error('[FirebaseREST] Failed to push trash event:', error);
        }
    }

    async testConnection(): Promise<boolean> {
        if (!this.projectId || !this.apiKey) {
            throw new Error('Firebase credentials are incomplete. Please provide API Key and Project ID.');
        }

        const authUrl = `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${this.apiKey}`;
        const authResponse = await fetch(authUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ returnSecureToken: true }),
        });

        if (!authResponse.ok) {
            const errorText = await authResponse.text();
            throw new Error(`Authentication failed (${authResponse.status}): ${errorText}`);
        }

        const authData = await authResponse.json();
        const testToken = authData.idToken;

        // Try reading a dummy path to verify RTDB access permissions
        const dbUrl = `https://${this.projectId}-default-rtdb.firebaseio.com/vaults/connection_test.json?auth=${testToken}`;
        const dbResponse = await fetch(dbUrl);

        if (!dbResponse.ok) {
            const errorText = await dbResponse.text();
            throw new Error(`Database access failed (${dbResponse.status}): ${errorText}`);
        }

        return true;
    }

    destroy(): void {
        // Stateless REST — nothing to clean up
        this.idToken = '';
    }
}
