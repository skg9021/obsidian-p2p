import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import {
  type BucketMetadata,
  type ObjectEntry,
  type ObjectStore,
  ObjectStoreError,
  type ObjectStoreOp,
} from '../../core/ports';
import { ObsidianHttpHandler } from '../../utils/obsidian-http-handler';

export interface S3ObjectStoreConfig {
  endpoint: string;
  region?: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  requestHandler?: ObsidianHttpHandler;
}

interface AwsErrorLike {
  name?: string;
  message?: string;
  Code?: string;
  $metadata?: {
    httpStatusCode?: number;
  };
}

function extractErrorInfo(err: unknown): {
  status: number | undefined;
  name: string | undefined;
  message: string;
} {
  if (err && typeof err === 'object') {
    const awsErr = err as AwsErrorLike;
    const status =
      typeof awsErr.$metadata?.httpStatusCode === 'number'
        ? awsErr.$metadata.httpStatusCode
        : undefined;
    const name =
      typeof awsErr.name === 'string'
        ? awsErr.name
        : typeof awsErr.Code === 'string'
          ? awsErr.Code
          : undefined;
    const message =
      typeof awsErr.message === 'string' && awsErr.message.length > 0
        ? awsErr.message
        : String(err);
    return { status, name, message };
  }
  return { status: undefined, name: undefined, message: String(err) };
}

function toObjectStoreError(op: ObjectStoreOp, err: unknown): ObjectStoreError {
  if (err instanceof ObjectStoreError) {
    return err;
  }
  const { status, message } = extractErrorInfo(err);
  return new ObjectStoreError(op, status, message);
}

/**
 * S3-compatible ObjectStore adapter built on `@aws-sdk/client-s3` and
 * `ObsidianHttpHandler` (`requestUrl`). Intentionally omits `delete` and
 * never writes `.probe` objects.
 */
export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;
  private readonly bucket: string;
  private useListForHead = false;

  constructor(config: S3ObjectStoreConfig) {
    this.bucket = config.bucket;
    const handler = config.requestHandler ?? new ObsidianHttpHandler();
    const clientConfig: S3ClientConfig = {
      endpoint: config.endpoint,
      region: config.region || 'us-east-1',
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      requestHandler: handler as unknown as S3ClientConfig['requestHandler'],
    };
    this.client = new S3Client(clientConfig);
  }

  async put(
    key: string,
    body: Uint8Array,
    opts?: { ifNoneMatch?: boolean },
  ): Promise<'created' | 'exists'> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ...(opts?.ifNoneMatch ? { IfNoneMatch: '*' } : {}),
        }),
      );
      return 'created';
    } catch (err: unknown) {
      const { status, name } = extractErrorInfo(err);
      if (opts?.ifNoneMatch && (status === 412 || name === 'PreconditionFailed')) {
        return 'exists';
      }
      throw toObjectStoreError('put', err);
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
      if (!response.Body) {
        return new Uint8Array(0);
      }
      const bytes = await response.Body.transformToByteArray();
      return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    } catch (err: unknown) {
      const { status, name } = extractErrorInfo(err);
      if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') {
        return null;
      }
      throw toObjectStoreError('get', err);
    }
  }

  async list(
    prefix: string,
    opts?: { startAfter?: string; delimiter?: string; max?: number },
  ): Promise<{ entries: ObjectEntry[]; prefixes: string[]; truncated: boolean }> {
    try {
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ...(opts?.startAfter !== undefined ? { StartAfter: opts.startAfter } : {}),
          ...(opts?.delimiter !== undefined ? { Delimiter: opts.delimiter } : {}),
          ...(opts?.max !== undefined ? { MaxKeys: opts.max } : {}),
        }),
      );

      const entries: ObjectEntry[] = (response.Contents ?? [])
        .filter((item): item is typeof item & { Key: string } => typeof item.Key === 'string')
        .map((item) => ({
          key: item.Key,
          size: item.Size ?? 0,
          lastModified: item.LastModified ? item.LastModified.getTime() : 0,
        }));
      const prefixes = (response.CommonPrefixes ?? [])
        .map((cp) => cp.Prefix)
        .filter((p): p is string => typeof p === 'string');

      return {
        entries,
        prefixes,
        truncated: Boolean(response.IsTruncated),
      };
    } catch (err: unknown) {
      throw toObjectStoreError('list', err);
    }
  }

  async head(key: string): Promise<boolean> {
    if (this.useListForHead) {
      return this.headViaList(key);
    }
    try {
      await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
      return true;
    } catch (err: unknown) {
      const { status, name, message } = extractErrorInfo(err);
      if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') {
        return false;
      }
      // Obsidian Android's requestUrl (HttpURLConnection) throws
      // "IOException Stream closed" on empty 404 HEAD responses.
      // Fall back to ListObjectsV2(Prefix: key, MaxKeys: 1) to verify existence.
      if (status === undefined && /stream\s*closed/i.test(message)) {
        this.useListForHead = true;
        return this.headViaList(key);
      }
      throw toObjectStoreError('head', err);
    }
  }

  private async headViaList(key: string): Promise<boolean> {
    try {
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: key,
          MaxKeys: 1,
        }),
      );
      return (response.Contents ?? []).some((item) => item.Key === key);
    } catch (err: unknown) {
      throw toObjectStoreError('head', err);
    }
  }

  async delete(
    _keys: string[],
  ): Promise<{ deleted: string[]; failed: Array<{ key: string; status?: number }> }> {
    throw new ObjectStoreError('delete', undefined, 'delete not implemented yet');
  }

  async getBucketMetadata(_prefix?: string): Promise<BucketMetadata> {
    const [versioning, lifecycle] = await Promise.all([
      this.fetchVersioning(),
      this.fetchLifecycle(),
    ]);
    return { versioning, lifecycle, hiddenVersionDays: null };
  }

  destroy(): void {
    this.client.destroy();
  }

  private async fetchVersioning(): Promise<BucketMetadata['versioning']> {
    try {
      const response = await this.client.send(
        new GetBucketVersioningCommand({ Bucket: this.bucket }),
      );
      if (response.Status === 'Enabled') {
        return 'enabled';
      }
      if (response.Status === 'Suspended') {
        return 'suspended';
      }
      return 'disabled';
    } catch {
      return 'unknown';
    }
  }

  private async fetchLifecycle(): Promise<BucketMetadata['lifecycle']> {
    try {
      const response = await this.client.send(
        new GetBucketLifecycleConfigurationCommand({ Bucket: this.bucket }),
      );
      return (response.Rules?.length ?? 0) > 0 ? 'configured' : 'none';
    } catch (err: unknown) {
      const { status, name } = extractErrorInfo(err);
      if (status === 404 || name === 'NoSuchLifecycleConfiguration') {
        return 'none';
      }
      return 'unknown';
    }
  }
}
