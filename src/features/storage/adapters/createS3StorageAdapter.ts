import type { StoragePort } from '@ankhorage/storage';
import {
  type _Object,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import type { S3StorageAdapterConfig } from '../../../types/s3Storage.js';

type S3ClientInstance = InstanceType<typeof S3Client>;
type StorageFailure = Extract<Awaited<ReturnType<StoragePort['upload']>>, { readonly ok: false }>;

interface StorageSuccess<T> {
  readonly ok: true;
  readonly data: T;
}

interface Config {
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly bucket?: string;
}

interface Context {
  readonly config: Config | null;
  readonly client: S3ClientInstance | null;
  readonly error: StorageFailure | null;
}

const DEFAULT_LIST_LIMIT = 100;
const DEFAULT_SIGNED_URL_EXPIRY_SECONDS = 900;
const S3_MAX_LIST_LIMIT = 1000;

/*** Create the provider-neutral storage port implemented by AWS S3. */
export function createS3StorageAdapter(config: S3StorageAdapterConfig): StoragePort {
  const context = createContext(config);
  return {
    upload: (input) => upload(context, input),
    remove: (input) => remove(context, input),
    list: (input) => list(context, input),
    resolve: (input) => resolve(context, input),
  };
}

/*** Construct an S3 client only after validating host-owned configuration. */
function createContext(input: S3StorageAdapterConfig): Context {
  const config = normalizeConfig(input);
  return config.ok
    ? {
        config: config.data,
        client: new S3Client({
          region: config.data.region,
          credentials: {
            accessKeyId: config.data.accessKeyId,
            secretAccessKey: config.data.secretAccessKey,
            sessionToken: config.data.sessionToken,
          },
        }),
        error: null,
      }
    : { config: null, client: null, error: config };
}

/*** Upload an object and use S3's conditional write unless upsert is enabled. */
async function upload(
  context: Context,
  input: Parameters<StoragePort['upload']>[0],
): ReturnType<StoragePort['upload']> {
  const ready = readyContext(context);
  if (!ready.ok) return ready;
  const bucket = resolveBucket(ready.data.config, input.bucket);
  if (!bucket.ok) return bucket;
  const path = resolvePath(input.path);
  if (!path.ok) return path;
  try {
    await ready.data.client.send(
      new PutObjectCommand({
        Bucket: bucket.data,
        Key: path.data,
        Body: input.body,
        ContentType: input.contentType,
        CacheControl: input.cacheControl,
        ...(input.upsert === true ? {} : { IfNoneMatch: '*' }),
      }),
    );
    return {
      ok: true,
      data: {
        asset: {
          ...identity(input.storageId, bucket.data, path.data),
          publicUrl: publicObjectUrl(ready.data.config.region, bucket.data, path.data),
        },
      },
    };
  } catch (error) {
    return operationError('upload', error);
  }
}

/*** Remove one object through the canonical storage remove operation. */
async function remove(
  context: Context,
  input: Parameters<StoragePort['remove']>[0],
): ReturnType<StoragePort['remove']> {
  const ready = readyContext(context);
  if (!ready.ok) return ready;
  const bucket = resolveBucket(ready.data.config, input.bucket);
  if (!bucket.ok) return bucket;
  const path = resolvePath(input.path);
  if (!path.ok) return path;
  try {
    await ready.data.client.send(new DeleteObjectCommand({ Bucket: bucket.data, Key: path.data }));
    return { ok: true };
  } catch (error) {
    return operationError('remove', error);
  }
}

/*** List object metadata through S3 continuation-token pagination. */
async function list(
  context: Context,
  input: Parameters<StoragePort['list']>[0],
): ReturnType<StoragePort['list']> {
  const ready = readyContext(context);
  if (!ready.ok) return ready;
  const bucket = resolveBucket(ready.data.config, input.bucket);
  if (!bucket.ok) return bucket;
  const limit = normalizeLimit(input.limit);
  if (!limit.ok) return limit;
  const prefix = normalizePrefix(input.prefix);
  try {
    const result = await ready.data.client.send(
      new ListObjectsV2Command({
        Bucket: bucket.data,
        Prefix: prefix,
        ContinuationToken: input.cursor,
        MaxKeys: limit.data,
      }),
    );
    const objects = (result.Contents ?? []).flatMap((object) =>
      metadata(object, input.storageId, bucket.data),
    );
    return {
      ok: true,
      data:
        result.NextContinuationToken === undefined
          ? { objects }
          : { objects, nextCursor: result.NextContinuationToken },
    };
  } catch (error) {
    return operationError('list', error);
  }
}

/*** Resolve an object to its public S3 address or a signed read URL. */
async function resolve(
  context: Context,
  input: Parameters<StoragePort['resolve']>[0],
): ReturnType<StoragePort['resolve']> {
  const ready = readyContext(context);
  if (!ready.ok) return ready;
  const bucket = resolveBucket(ready.data.config, input.bucket);
  if (!bucket.ok) return bucket;
  const path = resolvePath(input.path);
  if (!path.ok) return path;
  const access = input.access ?? 'signed';
  if (access === 'public') {
    return {
      ok: true,
      data: {
        asset: {
          ...identity(input.storageId, bucket.data, path.data),
          url: publicObjectUrl(ready.data.config.region, bucket.data, path.data),
          access,
        },
      },
    };
  }
  const expiry = normalizeExpiry(input.expiresInSeconds ?? DEFAULT_SIGNED_URL_EXPIRY_SECONDS);
  if (!expiry.ok) return expiry;
  try {
    const url = await getSignedUrl(
      ready.data.client,
      new GetObjectCommand({ Bucket: bucket.data, Key: path.data }),
      { expiresIn: expiry.data },
    );
    return {
      ok: true,
      data: { asset: { ...identity(input.storageId, bucket.data, path.data), url, access } },
    };
  } catch (error) {
    return operationError('resolve', error);
  }
}

/*** Return a usable client context or the stored configuration failure. */
function readyContext(
  context: Context,
): StorageSuccess<{ readonly config: Config; readonly client: S3ClientInstance }> | StorageFailure {
  return context.config === null || context.client === null
    ? (context.error ?? error('invalid_config', 'S3 Storage is not configured.'))
    : { ok: true, data: { config: context.config, client: context.client } };
}

/*** Validate the credentials and regional endpoint required by S3. */
function normalizeConfig(input: S3StorageAdapterConfig): StorageSuccess<Config> | StorageFailure {
  if (input.region.trim().length === 0) return error('invalid_config', 'S3 region is required.');
  if (input.accessKeyId.trim().length === 0)
    return error('invalid_config', 'S3 access key ID is required.');
  if (input.secretAccessKey.trim().length === 0)
    return error('invalid_config', 'S3 secret access key is required.');
  return {
    ok: true,
    data: {
      region: input.region.trim(),
      accessKeyId: input.accessKeyId.trim(),
      secretAccessKey: input.secretAccessKey.trim(),
      sessionToken: emptyToUndefined(input.sessionToken),
      bucket: emptyToUndefined(input.bucket),
    },
  };
}

/*** Require a request bucket or use the adapter's configured existing bucket. */
function resolveBucket(config: Config, bucket: string): StorageSuccess<string> | StorageFailure {
  const resolved = bucket.trim().length === 0 ? config.bucket : bucket.trim();
  return resolved === undefined
    ? error('missing_bucket', 'S3 bucket is required.')
    : { ok: true, data: resolved };
}

/*** Normalize a required S3 object key without changing its nested segments. */
function resolvePath(path: string): StorageSuccess<string> | StorageFailure {
  const normalized = path.trim().replace(/^\/+/, '');
  return normalized.length === 0
    ? error('validation_error', 'Storage path is required.')
    : { ok: true, data: normalized };
}

/*** Normalize a folder prefix to match only objects contained by that folder. */
function normalizePrefix(prefix: string | undefined): string {
  const normalized = prefix?.trim().replace(/^\/+|\/+$/g, '') ?? '';
  return normalized.length === 0 ? normalized : `${normalized}/`;
}

/*** Validate S3's bounded page-size range. */
function normalizeLimit(value: number | undefined): StorageSuccess<number> | StorageFailure {
  const limit = value ?? DEFAULT_LIST_LIMIT;
  return Number.isSafeInteger(limit) && limit > 0 && limit <= S3_MAX_LIST_LIMIT
    ? { ok: true, data: limit }
    : error('validation_error', 'Storage list limit must be an integer between 1 and 1000.');
}

/*** Validate the duration delegated to the AWS signing mechanism. */
function normalizeExpiry(value: number): StorageSuccess<number> | StorageFailure {
  return Number.isSafeInteger(value) && value > 0
    ? { ok: true, data: value }
    : error('validation_error', 'Signed URL expiry must be a positive integer in seconds.');
}

/*** Map S3 list metadata to the portable object metadata contract. */
function metadata(object: _Object, storageId: string | undefined, bucket: string) {
  if (object.Key === undefined || object.Key.length === 0) return [];
  return [
    {
      ...identity(storageId, bucket, object.Key),
      ...(object.Size === undefined ? {} : { sizeBytes: object.Size }),
      ...(object.LastModified === undefined
        ? {}
        : { updatedAt: object.LastModified.toISOString() }),
      ...(object.ETag === undefined ? {} : { etag: object.ETag }),
    },
  ];
}

/*** Preserve the caller's provider-neutral storage identity. */
function identity(storageId: string | undefined, bucket: string, path: string) {
  return storageId === undefined ? { bucket, path } : { storageId, bucket, path };
}

/*** Build S3's virtual-hosted public object URL with each key segment encoded. */
function publicObjectUrl(region: string, bucket: string, path: string): string {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  return `https://${bucket}.s3.${region}.amazonaws.com/${encodedPath}`;
}

/*** Convert optional text configuration fields to omitted values. */
function emptyToUndefined(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized === undefined || normalized.length === 0 ? undefined : normalized;
}

/*** Classify AWS service responses separately from transport failures. */
function operationError(operation: string, cause: unknown): StorageFailure {
  return isRecord(cause) && isRecord(cause.$metadata)
    ? providerError(operation, cause)
    : networkError(cause);
}

/*** Translate AWS service failures into the portable storage result shape. */
function providerError(operation: string, cause: unknown): StorageFailure {
  return error('provider_error', providerMessage(cause) ?? 'S3 returned an error.', {
    operation,
    error: cause,
  });
}

/*** Preserve AWS SDK transport failures as portable storage errors. */
function networkError(cause: unknown): StorageFailure {
  return error('network_error', 'Unable to reach S3.', cause);
}

/*** Construct one portable storage failure. */
function error(code: string, message: string, cause?: unknown): StorageFailure {
  return cause === undefined
    ? { ok: false, error: { code, message } }
    : { ok: false, error: { code, message, cause } };
}

/*** Extract the message supplied by an AWS SDK error. */
function providerMessage(value: unknown): string | undefined {
  return value instanceof Error && value.message.length > 0 ? value.message : undefined;
}

/*** Narrow unknown provider error values to property records. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
