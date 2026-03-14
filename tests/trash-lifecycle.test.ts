import { S3SyncService } from '../src/services/s3-sync.service';
import { CopyObjectCommand, DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import * as Y from 'yjs';

// Mock obsidian classes
jest.mock('obsidian', () => ({
    App: jest.fn(),
    Plugin: jest.fn(),
    PluginSettingTab: jest.fn(),
    Setting: jest.fn(),
    Modal: class {},
    Notice: jest.fn(),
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
    let mockYjsService: any;
    let mockSecurityService: any;
    let mockLeaderElection: any;
    let s3ClientInstance: any;

    beforeEach(async () => {
        // Clear mocks
        jest.clearAllMocks();

        // Setup Y.Doc and Tombstones
        const ydoc = new Y.Doc();
        const tombstones = ydoc.getMap('deleted-files');

        mockYjsService = {
            ydoc,
            tombstones,
            log: jest.fn()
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

        service = new S3SyncService(settings, mockYjsService, mockSecurityService, mockLeaderElection);
        
        // Suppress logger
        jest.spyOn(console, 'info').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});

        await service.initialize();

        // Capture the mocked S3Client instance so we can inspect its send() calls
        s3ClientInstance = (S3Client as unknown as jest.Mock).mock.results[0].value;
    });

    afterEach(() => {
        service.destroy();
    });

    it('Phase 1: Soft-Delete (CRDT Tombstone mapping)', () => {
        // Phase 1 is primarily handled by yjs.service setting a tombstone in the CRDT
        // We simulate that here to ensure the state updates correctly via Yjs.
        const filePath = 'folder/deleted-file.md';
        
        mockYjsService.ydoc.transact(() => {
            mockYjsService.tombstones.set(filePath, {
                deletedBy: 'TestUser',
                deletedAt: 1600000000000
            });
        });

        // Verify the CRDT accepted the tombstone map
        expect(mockYjsService.tombstones.has(filePath)).toBe(true);
        expect(mockYjsService.tombstones.get(filePath).deletedBy).toBe('TestUser');
    });

    it('Phase 2: Warm Transition (moveAssetToTrash) - Leader ONLY', async () => {
        const hash = 'a1b2c3d4e5f6';
        
        await service.moveAssetToTrash(hash);

        // Leader should issue a CopyObject followed by a DeleteObject to emulate a Move
        expect(CopyObjectCommand).toHaveBeenCalledWith({
            Bucket: 'test-bucket',
            CopySource: 'test-bucket/vault-mocked-vault-has/assets/a1b2c3d4e5f6',
            Key: 'vault-mocked-vault-has/trash/a1b2c3d4e5f6'
        });

        expect(DeleteObjectCommand).toHaveBeenCalledWith({
            Bucket: 'test-bucket',
            Key: 'vault-mocked-vault-has/assets/a1b2c3d4e5f6'
        });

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
        expect(DeleteObjectCommand).toHaveBeenCalledWith({
            Bucket: 'test-bucket',
            Key: 'vault-mocked-vault-has/trash/a1b2c3d4e5f6'
        });

        expect(s3ClientInstance.send).toHaveBeenCalledTimes(1);
    });
});
