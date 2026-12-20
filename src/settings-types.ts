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

  // S3-compatible bucket settings
  s3Endpoint: string;
  s3Region: string;
  s3BucketName: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
}

export const DEFAULT_SETTINGS: P2PSettings = {
  settingsVersion: 1,
  vaultId: '',
  deviceName: 'Obsidian-Device-' + Math.floor(Math.random() * 1000),
  enableDebugLogs: false,
  debugLevel: 'info',
  maxSyncFileSize: 10,
  maxLruNoteDocs: 50,
  keepFullCopy: false,
  pollIntervalSeconds: 60,

  s3Endpoint: 'https://s3.us-west-004.backblazeb2.com',
  s3Region: 'us-west-004',
  s3BucketName: '',
  s3AccessKeyId: '',
  s3SecretAccessKey: '',
};

export function hasCompleteS3Settings(settings: P2PSettings): boolean {
  return Boolean(
    settings.s3Endpoint.trim() &&
      settings.s3BucketName.trim() &&
      settings.s3AccessKeyId.trim() &&
      settings.s3SecretAccessKey.trim(),
  );
}
