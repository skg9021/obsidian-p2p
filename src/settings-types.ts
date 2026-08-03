export type LocalNetworkMode = 'off' | 'auto' | 'server' | 'client';

export interface P2PSettings {
    deviceName: string;
    secretKey: string;
    discoveryServer: string;
    mqttUsername: string;
    mqttPassword: string;
    iceServersJSON: string;
    enableLocalSync: boolean;
    localNetworkMode: LocalNetworkMode;
    localSyncPort: number;
    manualServerAddress: string;
    manualServerPort: number;
    syncDeltaFrequency: number;
    discoveredLocalAddress: string | null;
    isPrimaryHost: boolean;
    enableQRCodeSetup: boolean;
    enableDebugLogs: boolean;
    debugLevel: 'info' | 'debug' | 'trace';
    enableMqttDiscovery: boolean;
    enableWebRtcSync: boolean;
    userColor: string;

    // Mailbox Backend (mutually exclusive: only one active at a time)
    mailboxBackend: 'none' | 'firebase' | 'redis';

    // Firebase credentials (used when mailboxBackend === 'firebase')
    firebaseApiKey: string;
    firebaseProjectId: string;
    firebaseAppId: string;
    firebaseAuthDomain: string;

    // Redis credentials (used when mailboxBackend === 'redis')
    redisUrl: string;
    redisToken: string;

    // S3 Settings
    enableS3Sync: boolean;
    enableHumanReadableSnapshots: boolean;
    s3Endpoint: string;
    s3Region: string;
    s3AccessKeyId: string;
    s3SecretAccessKey: string;
    s3BucketName: string;

    trashRetentionDays: number;
    snapshotIntervalMinutes: number;
    maxSyncFileSize: number; // in MB

    // MD Offloading (Snapshot CAS)
    enableAggressiveReplication: boolean;
    maxLruNoteDocs: number;
}

export const DEFAULT_SETTINGS: P2PSettings = {
    deviceName: 'Obsidian-Device-' + Math.floor(Math.random() * 1000),
    secretKey: 'my-secret-key',
    discoveryServer: 'wss://test.mosquitto.org:8081/mqtt',
    mqttUsername: '',
    mqttPassword: '',
    iceServersJSON: '[{"urls":"stun:stun.l.google.com:19302"}]',
    enableLocalSync: false,
    localNetworkMode: 'off',
    localSyncPort: 3030,
    manualServerAddress: '',
    manualServerPort: 3030,
    syncDeltaFrequency: 1000,
    discoveredLocalAddress: null,
    isPrimaryHost: false,
    enableQRCodeSetup: false,
    enableDebugLogs: false,
    debugLevel: 'info',
    enableMqttDiscovery: false,
    enableWebRtcSync: false,
    userColor: '#' + Math.floor(Math.random() * 16777215).toString(16).padStart(6, '0'),

    // Mailbox Backend
    mailboxBackend: 'none',

    // Firebase credentials
    firebaseApiKey: '',
    firebaseProjectId: '',
    firebaseAppId: '',
    firebaseAuthDomain: '',

    // Redis credentials
    redisUrl: '',
    redisToken: '',

    // S3 Settings
    enableS3Sync: false,
    enableHumanReadableSnapshots: false,
    s3Endpoint: 'https://s3.us-west-004.backblazeb2.com',
    s3Region: 'us-west-004',
    s3AccessKeyId: '',
    s3SecretAccessKey: '',
    s3BucketName: '',

    trashRetentionDays: 30,
    snapshotIntervalMinutes: 30,
    maxSyncFileSize: 10,

    // MD Offloading
    enableAggressiveReplication: false,
    maxLruNoteDocs: 10
};

export const ENABLE_QR_FUNCTIONALITY = false;
