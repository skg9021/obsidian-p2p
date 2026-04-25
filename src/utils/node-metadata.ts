import { INodeMetadata } from '../core/interfaces';

/**
 * NodeMetadata: Utility functions for creating and validating shared node metadata.
 * Using a utility object instead of a class to avoid instantiation overhead 
 * while maintaining strict typing and consistent defaults.
 */
export const NodeMetadata = {
    /**
     * Creates a new metadata object with default timestamps.
     */
    create: (filename: string, type: 'file' | 'folder', hash?: string): INodeMetadata => ({
        filename,
        type,
        ctime: Date.now(),
        mtime: Date.now(),
        hash
    }),

    /**
     * Type guard to check if an object satisfies the INodeMetadata interface.
     */
    validate: (meta: any): meta is INodeMetadata => {
        return (
            typeof meta?.filename === 'string' &&
            (meta.type === 'file' || meta.type === 'folder') &&
            typeof meta.ctime === 'number' &&
            typeof meta.mtime === 'number'
        );
    }
};
