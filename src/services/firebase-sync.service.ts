import { initializeApp, FirebaseApp } from 'firebase/app';
import { getDatabase, ref, onChildAdded, push, remove, Database, serverTimestamp, set } from 'firebase/database';
import { getAuth, signInAnonymously, Auth } from 'firebase/auth';
import { SecurityService } from '../security';
import { YjsService } from './yjs.service';
import { LeaderElectionService } from './leader-election.service';
import { P2PSettings } from '../settings';
import { logger } from './logger.service';

export class FirebaseSyncService {
    private app: FirebaseApp | null = null;
    private db: Database | null = null;
    private auth: Auth | null = null;

    private vaultId: string | null = null;
    private updatesRef: any;
    private trashRef: any;

    private lastUpdateKey: string | null = null;
    // Debounce to prevent echo loops
    private isApplyingRemoteUpdate = false;

    constructor(
        private settings: P2PSettings,
        private yjsService: YjsService,
        private securityService: SecurityService,
        private leaderElectionService: LeaderElectionService
    ) { }

    async initialize() {
        if (!this.settings.firebaseProjectId || !this.settings.firebaseApiKey) {
            logger.warn('Firebase credentials not complete. FirebaseSyncService disabled.');
            return;
        }

        try {
            this.app = initializeApp({
                apiKey: this.settings.firebaseApiKey,
                projectId: this.settings.firebaseProjectId,
                appId: this.settings.firebaseAppId,
                authDomain: this.settings.firebaseAuthDomain,
                // Assumes default RTDB url format
                databaseURL: `https://${this.settings.firebaseProjectId}-default-rtdb.firebaseio.com`
            });

            this.db = getDatabase(this.app);
            this.auth = getAuth(this.app);

            await signInAnonymously(this.auth);
            logger.info('[FirebaseSync] Authenticated anonymously');

            const roomHash = await this.securityService.hashString(this.settings.secretKey);
            this.vaultId = `vault-${roomHash.substring(0, 16)}`;

            this.updatesRef = ref(this.db, `vaults/${this.vaultId}/updates`);
            this.trashRef = ref(this.db, `vaults/${this.vaultId}/trash_events`);

            this.setupListeners();
            logger.info(`[FirebaseSync] Connected to vault: ${this.vaultId}`);

        } catch (error) {
            logger.error('[FirebaseSync] Failed to initialize Firebase:', error);
        }
    }

    private setupListeners() {
        // 1. Listen for new Yjs updates from other peers
        onChildAdded(this.updatesRef, (snapshot) => {
            if (this.isApplyingRemoteUpdate || snapshot.key === this.lastUpdateKey) return;

            try {
                const data = snapshot.val();
                if (data && data.delta) {
                    // Convert base64 back to Uint8Array
                    const updateBinary = Uint8Array.from(atob(data.delta), c => c.charCodeAt(0));

                    this.isApplyingRemoteUpdate = true;
                    this.yjsService.ydoc.transact(() => {
                        import('yjs').then(Y => {
                            Y.applyUpdate(this.yjsService.ydoc, updateBinary, 'firebase');
                        });
                    }, 'firebase');
                    this.isApplyingRemoteUpdate = false;
                }
            } catch (e) {
                logger.error('[FirebaseSync] Error applying remote update', e);
                this.isApplyingRemoteUpdate = false;
            }
        });

        // 2. Transmit local Yjs updates to Firebase
        this.yjsService.ydoc.on('update', (update: Uint8Array, origin: any) => {
            if (origin === 'firebase') return; // Don't echo

            // Base64 encode the binary delta
            let binaryString = "";
            for (let i = 0; i < update.length; i++) {
                binaryString += String.fromCharCode(update[i]);
            }
            const base64Update = btoa(binaryString);

            if (this.db) {
                const newUpdateRef = push(this.updatesRef);
                this.lastUpdateKey = newUpdateRef.key;

                set(newUpdateRef, {
                    delta: base64Update,
                    timestamp: serverTimestamp()
                }).catch(err => logger.error('[FirebaseSync] Failed to push update', err));
            }
        });

        // 3. Listen to local file deletions to populate Trash
        // This coordinates with yjsService tombstoning, but pushes explicitly to hot layer
        this.yjsService.tombstones.observe((event) => {
            // Let Leader handle garbage collection mapping in S3,
            // But anyone can register a trash event.
            const keys = Array.from(event.keysChanged);
            for (const path of keys) {
                const meta = this.yjsService.tombstones.get(path);
                if (meta) {
                    this.pushTrashEvent(path, meta);
                }
            }
        });
    }

    private pushTrashEvent(path: string, meta: any) {
        if (!this.db || !this.trashRef) return;

        // Using TTL mechanism natively if supported, otherwise store retention expiry
        const ttlMs = this.settings.trashRetentionDays * 24 * 60 * 60 * 1000;
        const expiryTime = Date.now() + ttlMs;

        // Use path as a safe key - replace slashes with hyphens
        const safePath = path.replace(/[\/\.]/g, '-');
        const specificTrashRef = ref(this.db, `vaults/${this.vaultId}/trash_events/${safePath}`);

        set(specificTrashRef, {
            path: path,
            deletedAt: meta.deletedAt || serverTimestamp(),
            deletedBy: meta.deletedBy || this.settings.deviceName,
            expiresAt: expiryTime
        }).catch(err => logger.error('[FirebaseSync] Failed to push trash event', err));
    }

    /**
     * Called by S3SyncService ONLY if this peer is the Leader, right after a successful S3 Snapshot
     */
    public async purgeUploadedUpdates() {
        if (!this.leaderElectionService.getIsLeader()) return;
        if (!this.db || !this.updatesRef) return;

        logger.info('[FirebaseSync] Leader: Purging old updates after S3 snapshot');
        try {
            // In a robust implementation, we'd query by timestamp prior to the snapshot.
            // For now, we clear the entire updates path because S3 has the full state.
            await remove(this.updatesRef);
            this.lastUpdateKey = null;
        } catch (e) {
            logger.error('[FirebaseSync] Failed to purge updates', e);
        }
    }

    public destroy() {
        // Disconnect logic if necessary
    }
}
