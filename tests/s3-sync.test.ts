import { S3SyncService } from '../src/adapters/storage/s3-sync.service';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

// Mock obsidian classes
jest.mock('obsidian', () => ({
    App: jest.fn(),
    Plugin: jest.fn(),
    PluginSettingTab: jest.fn(),
    Setting: jest.fn(),
    Modal: class {},
    Notice: jest.fn(),
    Events: class {
        on = jest.fn();
        off = jest.fn();
        trigger = jest.fn();
    }
}));

import { P2PSettings, DEFAULT_SETTINGS } from '../src/settings';

// Mock the AWS S3 SDK
jest.mock('@aws-sdk/client-s3', () => {
    return {
        S3Client: jest.fn(() => ({
            send: jest.fn().mockResolvedValue({})
        })),
        PutObjectCommand: jest.fn(),
        GetObjectCommand: jest.fn(),
        DeleteObjectCommand: jest.fn(),
        CopyObjectCommand: jest.fn(),
        ListObjectsV2Command: jest.fn()
    };
});

describe('S3 Sync Service', () => {
    let service: S3SyncService;
    let mockLoroService: any;
    let mockSecurityService: any;
    let mockLeaderElection: any;
    let s3ClientInstance: any;

    beforeEach(async () => {
        jest.clearAllMocks();

        mockLoroService = {
            exportSnapshot: jest.fn().mockReturnValue(new Uint8Array([1, 2, 3])),
            getAllNodePaths: jest.fn().mockReturnValue(new Map([['test-file.md', 'node-1']])),
            syncableDoc: {
                getMetadata: jest.fn().mockReturnValue({ type: 'file' }),
                getText: jest.fn().mockReturnValue('Mock Content')
            },
            doc: {
                getMap: jest.fn().mockReturnValue({
                    get: jest.fn().mockReturnValue('old-hash'),
                    set: jest.fn()
                })
            },
            peerId: 'peer-12345'
        };

        mockSecurityService = {
            hashString: jest.fn().mockResolvedValue('mocked-vault-hash')
        };

        mockLeaderElection = {
            getIsLeader: jest.fn().mockReturnValue(true),
            onLeaderChange: jest.fn()
        };

        const settings: P2PSettings = {
            ...DEFAULT_SETTINGS,
            enableS3Sync: true,
            s3Endpoint: 'https://s3.example.com',
            s3AccessKeyId: 'test-key',
            s3SecretAccessKey: 'test-secret',
            s3BucketName: 'test-bucket',
            secretKey: 'my-secret',
            enableHumanReadableSnapshots: true
        };

        service = new S3SyncService(settings, mockLoroService, mockSecurityService, mockLeaderElection);
        
        await service.initialize();
        s3ClientInstance = (S3Client as unknown as jest.Mock).mock.results[0].value;
    });

    afterEach(() => {
        service.destroy();
    });

    it('should initialize S3Client and format vaultId correctly', async () => {
        expect(S3Client).toHaveBeenCalled();
        expect((service as any).vaultId).toBe('vault-mocked-vault-has');
    });

    it('should resolve peerId correctly', () => {
        expect(service.getPeerId()).toBe('peer-12345');
    });

    it('should upload markdown snapshots to peer-isolated paths', async () => {
        await service.performHumanReadableSnapshot();

        expect(PutObjectCommand).toHaveBeenCalledWith(expect.objectContaining({
            Bucket: 'test-bucket',
            Key: 'vault-mocked-vault-has/peers/peer-12345/test-file.md',
            Body: 'Mock Content',
            ContentType: 'text/markdown'
        }));
    });

    it('should allow non-leader peers to perform human-readable snapshot and bypass Loro state snapshot', async () => {
        mockLeaderElection.getIsLeader.mockReturnValue(false);
        jest.clearAllMocks();

        await service.performPeriodicSnapshot();

        // Should NOT put Loro state snapshot (latest.loro)
        expect(PutObjectCommand).not.toHaveBeenCalledWith(expect.objectContaining({
            Key: 'vault-mocked-vault-has/state/latest.loro'
        }));

        // Should still put Markdown snapshot to peer-isolated path
        expect(PutObjectCommand).toHaveBeenCalledWith(expect.objectContaining({
            Key: 'vault-mocked-vault-has/peers/peer-12345/test-file.md'
        }));
    });
});
