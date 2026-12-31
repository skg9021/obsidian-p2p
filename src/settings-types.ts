export interface P2PSettings {
  settingsVersion: 1;
  vaultId: string;
  deviceName: string;
  enableDebugLogs: boolean;
  debugLevel: 'info' | 'debug' | 'trace';
  maxSyncFileSize: number; // in MB
  maxLruNoteDocs: number;
  keepFullCopy: boolean;
  pollIntervalSeconds: number;
  gcGraceDays: number;
  gcIntervalDays: number;
  storageQuotaGb: number;

  // Non-secret S3-compatible bucket address (credentials live in LocalSecureStore)
  s3Endpoint: string;
  s3Region: string;
  s3BucketName: string;
}

export const DEFAULT_SETTINGS: P2PSettings = {
  settingsVersion: 1,
  vaultId: '',
  deviceName: '',
  enableDebugLogs: false,
  debugLevel: 'info',
  maxSyncFileSize: 10,
  maxLruNoteDocs: 50,
  keepFullCopy: false,
  pollIntervalSeconds: 90,
  gcGraceDays: 180,
  gcIntervalDays: 7,
  storageQuotaGb: 10,

  s3Endpoint: 'https://s3.us-west-004.backblazeb2.com',
  s3Region: 'us-west-004',
  s3BucketName: '',
};
