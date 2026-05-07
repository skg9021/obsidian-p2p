import { createTestLoroService } from './__helpers__/create-loro-service';
import { logger } from '../src/utils/logger';

describe('LoroService Persistence', () => {
    let mockApp: any;
    let service: any;
    let mockBlobStorage: any;

    beforeEach(() => {
        mockApp = {
            vault: {
                adapter: { 
                    exists: jest.fn().mockResolvedValue(false),
                    readBinary: jest.fn(),
                    writeBinary: jest.fn()
                },
                getAbstractFileByPath: jest.fn()
            }
        };
    });

    afterEach(async () => {
        if (service) await service.destroy();
    });

    it('should load root snapshot from storage on boot', async () => {
        const res = await createTestLoroService({});
        service = res.service;
        mockBlobStorage = res.mockBlobStorage;
        
        // Spy on storage.load
        const loadSpy = jest.spyOn(mockBlobStorage, 'load');
        
        await service.loadRegistrySnapshot();
        
        expect(loadSpy).toHaveBeenCalledWith('__root_vault_state__');
    });

    it('should save root snapshot to storage on flush', async () => {
        const res = await createTestLoroService({});
        service = res.service;
        mockBlobStorage = res.mockBlobStorage;
        
        // Spy on storage.save
        const saveSpy = jest.spyOn(mockBlobStorage, 'save');
        
        await service.flushRegistry();
        
        expect(saveSpy).toHaveBeenCalledWith('__root_vault_state__', expect.any(Uint8Array));
    });
});
