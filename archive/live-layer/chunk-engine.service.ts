import { logger } from '../../utils/logger';

/**
 * ChunkEngine: Manages the segmentation of outgoing files and reassembly of incoming bytes.
 */
export class ChunkEngine {
    // Hash -> { Map(index -> data), totalChunks, received }
    private incomingChunks: Map<string, { chunks: Map<number, Uint8Array>, total: number, received: number }> = new Map();
    
    constructor(private readonly CHUNK_SIZE: number = 64 * 1024) {}

    public processChunk(hash: string, index: number, total: number, data: Uint8Array): Uint8Array | null {
        let incoming = this.incomingChunks.get(hash);
        if (!incoming) {
            logger.debug(`[ChunkEngine] Starting reassembly for ${hash.substring(0,8)} | Total ${total} chunks from peer`);
            incoming = { chunks: new Map(), total, received: 0 };
            this.incomingChunks.set(hash, incoming);
        }

        if (!incoming.chunks.has(index)) {
            if (index >= total) {
                logger.error(`[ChunkEngine] Received out-of-bounds chunk ${index} (Total: ${total}) for ${hash.substring(0,8)}`);
                return null;
            }
            incoming.chunks.set(index, data);
            incoming.received++;
            
            if (incoming.received % 10 === 0 || incoming.received === total) {
                logger.debug(`[ChunkEngine] Progress for ${hash.substring(0,8)}: ${incoming.received}/${total} chunks`);
            }
        } else {
            logger.debug(`[ChunkEngine] Dropping duplicate chunk ${index} for ${hash.substring(0,8)}`);
        }

        if (incoming.received === incoming.total) {
            this.incomingChunks.delete(hash);
            return this.reassemble(incoming.chunks, incoming.total);
        }
        
        return null;
    }

    private reassemble(chunks: Map<number, Uint8Array>, total: number): Uint8Array {
        const totalLength = Array.from(chunks.values()).reduce((acc, c) => acc + c.length, 0);
        const combined = new Uint8Array(totalLength);
        let offset = 0;
        for (let i = 0; i < total; i++) {
            const c = chunks.get(i)!;
            combined.set(c, offset);
            offset += c.length;
        }
        return combined;
    }

    /**
     * Segments a full buffer into JSON-safe chunks for Trystero action transport.
     */
    public segment(hash: string, fullBuffer: Uint8Array, callback: (payload: any) => Promise<void>) {
        const totalChunks = Math.ceil(fullBuffer.length / this.CHUNK_SIZE);
        
        for (let i = 0; i < totalChunks; i++) {
            const start = i * this.CHUNK_SIZE;
            const end = Math.min(start + this.CHUNK_SIZE, fullBuffer.length);
            const chunk = fullBuffer.slice(start, end);
            
            callback({ 
                hash, 
                index: i, 
                total: totalChunks,
                chunk: chunk // Raw Uint8Array (binary-safe with MsgPack)
            });
        }
    }

    public isPending(hash: string): boolean {
        return this.incomingChunks.has(hash);
    }

    public getTransferProgress(): { hash: string, progress: number }[] {
        const progress: { hash: string, progress: number }[] = [];
        this.incomingChunks.forEach((val, hash) => {
            progress.push({
                hash,
                progress: Math.floor((val.received / val.total) * 100)
            });
        });
        return progress;
    }

    public clear(hash: string) {
        this.incomingChunks.delete(hash);
    }

    public clearAll() {
        this.incomingChunks.clear();
        logger.info('[ChunkEngine] All reassembly buffers cleared');
    }
}
