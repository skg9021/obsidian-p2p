import { S3SyncService } from '../src/adapters/storage/s3-sync.service';
import { CopyObjectCommand, DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';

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

describe('Trash Lifecycle', () => {
    let service: S3SyncService;
    let mockLoroService: any;
    let mockSecurityService: any;
    let mockLeaderElection: any;
    let s3ClientInstance: any;

    beforeEach(async () => {
        // Clear mocks
        jest.clearAllMocks();

        mockLoroService = {
            exportSnapshot: jest.fn().mockReturnValue(new Uint8Array([1, 2, 3])),
            getAllNodePaths: jest.fn().mockReturnValue(new Map()),
            tree: {
                getNodeByID: jest.fn()
            },
            vaultRegistry: {
                get: jest.fn(),
                set: jest.fn()
            },
            doc: {
                getMap: jest.fn().mockReturnValue({
                    get: jest.fn(),
                    set: jest.fn()
                })
            }
        };

        mockSecurityService = {
            hashString: jest.fn().mockResolvedValue('mocked-vault-hash')
        };

        mockLeaderElection = {
            getIsLeader: jest.fn().mockReturnValue(true), // We are the leader
            onLeaderChange: jest.fn()
        };

        const settings: P2PSettings = {
            ...DEFAULT_SETTINGS,
            s3Endpoint: 'https://s3.example.com',
            s3AccessKeyId: 'test-key',
            s3SecretAccessKey: 'test-secret',
            s3BucketName: 'test-bucket',
            secretKey: 'my-secret'
        };

        service = new S3SyncService(settings, mockLoroService, mockSecurityService, mockLeaderElection);
        
        // Suppress logger
        // Note: we use our custom logger, which might need mocking if it's too noisy
        // but here we just want to ensure it doesn't crash.

        await service.initialize();

        // Capture the mocked S3Client instance so we can inspect its send() calls
        s3ClientInstance = (S3Client as unknown as jest.Mock).mock.results[0].value;
        s3ClientInstance.send.mockClear();
    });

    afterEach(() => {
        service.destroy();
    });

    it('Phase 2: Warm Transition (moveAssetToTrash) - Leader ONLY', async () => {
        const hash = 'a1b2c3d4e5f6';
        
        await service.moveAssetToTrash(hash);

        // Leader should issue a CopyObject followed by a DeleteObject to emulate a Move
        expect(CopyObjectCommand).toHaveBeenCalledWith(expect.objectContaining({
            Bucket: 'test-bucket',
            Key: 'vault-mocked-vault-has/trash/a1b2c3d4e5f6'
        }));

        expect(DeleteObjectCommand).toHaveBeenCalledWith(expect.objectContaining({
            Bucket: 'test-bucket',
            Key: 'vault-mocked-vault-has/assets/a1b2c3d4e5f6'
        }));

        expect(s3ClientInstance.send).toHaveBeenCalledTimes(2);
    });

    it('Phase 2: Non-leader should NOT move assets to trash', async () => {
        mockLeaderElection.getIsLeader.mockReturnValue(false); // We are not leader
        
        const hash = 'a1b2c3d4e5f6';
        await service.moveAssetToTrash(hash);

        // Non-leader does nothing
        expect(CopyObjectCommand).not.toHaveBeenCalled();
        expect(DeleteObjectCommand).not.toHaveBeenCalled();
        expect(s3ClientInstance.send).not.toHaveBeenCalled();
    });

    it('Phase 3: Hard-Delete (emptyTrash) - Leader ONLY', async () => {
        const hash = 'a1b2c3d4e5f6';
        
        await service.emptyTrash(hash);

        // Leader should issue a DeleteObject for the item in the trash/ prefix
        expect(DeleteObjectCommand).toHaveBeenCalledWith(expect.objectContaining({
            Bucket: 'test-bucket',
            Key: 'vault-mocked-vault-has/trash/a1b2c3d4e5f6'
        }));

        expect(s3ClientInstance.send).toHaveBeenCalledTimes(1);
    });
});
