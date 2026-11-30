import { expect, it } from 'bun:test';

import { createS3ClientStub, mockS3Modules } from '../../../createS3StorageAdapter.testSupport.js';

interface SignedUrlCall {
  readonly command: { readonly kind: string; readonly input: Record<string, unknown> };
  readonly options: unknown;
}

/*** Build a configured S3 adapter with deterministic AWS SDK test doubles. */
async function createFixture() {
  const client = createS3ClientStub();
  const signedUrlCalls: SignedUrlCall[] = [];
  mockS3Modules({ client, signedUrlCalls });
  const { createS3StorageAdapter } = await import('./createS3StorageAdapter.js');
  return {
    client,
    signedUrlCalls,
    adapter: createS3StorageAdapter({
      region: 'eu-central-1',
      accessKeyId: 'access-key',
      secretAccessKey: 'secret-key',
      bucket: 'media',
    }),
  };
}

it('implements upload, remove, and continuation-token listing through S3', async () => {
  const { adapter, client } = await createFixture();
  setOperationResponses(client);

  await expectUpload(adapter);
  await expectRemoval(adapter);
  await expectList(adapter);

  expect(client.calls).toEqual([
    {
      kind: 'PutObjectCommand',
      input: {
        Bucket: 'media',
        Key: 'hero image.png',
        Body: new Uint8Array([1, 2, 3]),
        ContentType: 'image/png',
        CacheControl: 'max-age=60',
        IfNoneMatch: '*',
      },
    },
    { kind: 'DeleteObjectCommand', input: { Bucket: 'media', Key: 'hero.png' } },
    {
      kind: 'ListObjectsV2Command',
      input: {
        Bucket: 'media',
        Prefix: 'authoring/',
        ContinuationToken: 'current-page',
        MaxKeys: 2,
      },
    },
  ]);
});

/*** Supply one complete paginated S3 object response for operation assertions. */
function setOperationResponses(client: ReturnType<typeof createS3ClientStub>): void {
  client.responses.PutObjectCommand = {};
  client.responses.DeleteObjectCommand = {};
  client.responses.ListObjectsV2Command = {
    Contents: [
      {
        Key: 'authoring/hero image.png',
        Size: 3,
        LastModified: new Date('2026-10-11T10:00:00.000Z'),
        ETag: '"etag-1"',
      },
    ],
    NextContinuationToken: 'next-page',
  };
}

/*** Assert that upload retains identity and defaults to S3 no-overwrite semantics. */
async function expectUpload(
  adapter: Awaited<ReturnType<typeof createFixture>>['adapter'],
): Promise<void> {
  await expectResolved(
    adapter.upload({
      storageId: 'primary',
      bucket: 'media',
      path: '/hero image.png',
      body: new Uint8Array([1, 2, 3]),
      contentType: 'image/png',
      cacheControl: 'max-age=60',
    }),
    {
      ok: true,
      data: {
        asset: {
          storageId: 'primary',
          bucket: 'media',
          path: 'hero image.png',
          publicUrl: 'https://media.s3.eu-central-1.amazonaws.com/hero%20image.png',
        },
      },
    },
  );
}

it('allows replacing an object only when upsert is explicitly enabled', async () => {
  const { adapter, client } = await createFixture();
  client.responses.PutObjectCommand = {};

  await expectResolved(
    adapter.upload({ bucket: 'media', path: 'hero.png', body: new Uint8Array([1]), upsert: true }),
    {
      ok: true,
      data: {
        asset: {
          bucket: 'media',
          path: 'hero.png',
          publicUrl: 'https://media.s3.eu-central-1.amazonaws.com/hero.png',
        },
      },
    },
  );
  expect(client.calls).toEqual([
    {
      kind: 'PutObjectCommand',
      input: { Bucket: 'media', Key: 'hero.png', Body: new Uint8Array([1]) },
    },
  ]);
});

/*** Assert that remove maps directly to the provider-neutral void result. */
async function expectRemoval(
  adapter: Awaited<ReturnType<typeof createFixture>>['adapter'],
): Promise<void> {
  await expectResolved(
    adapter.remove({ storageId: 'primary', bucket: 'media', path: '/hero.png' }),
    { ok: true },
  );
}

/*** Assert that list preserves S3's opaque next continuation token. */
async function expectList(
  adapter: Awaited<ReturnType<typeof createFixture>>['adapter'],
): Promise<void> {
  await expectResolved(
    adapter.list({
      storageId: 'primary',
      bucket: 'media',
      prefix: '/authoring/',
      cursor: 'current-page',
      limit: 2,
    }),
    {
      ok: true,
      data: {
        objects: [
          {
            storageId: 'primary',
            bucket: 'media',
            path: 'authoring/hero image.png',
            sizeBytes: 3,
            updatedAt: '2026-10-11T10:00:00.000Z',
            etag: '"etag-1"',
          },
        ],
        nextCursor: 'next-page',
      },
    },
  );
}

/*** Await Bun's matcher through a native promise boundary. */
async function expectResolved(actual: Promise<unknown>, expected: unknown): Promise<void> {
  await Promise.resolve().then(() => expect(actual).resolves.toEqual(expected));
}

it('resolves public URLs and uses AWS signing for signed URLs', async () => {
  const { adapter, client, signedUrlCalls } = await createFixture();
  client.responses.getSignedUrl = 'https://signed.example/hero.png';

  await expectPublicUrl(adapter);
  await expectSignedUrl(adapter);
  expect(signedUrlCalls).toEqual([
    {
      command: { kind: 'GetObjectCommand', input: { Bucket: 'media', Key: 'hero.png' } },
      options: { expiresIn: 600 },
    },
  ]);
});

/*** Assert public S3 URL resolution preserves the storage identity. */
async function expectPublicUrl(
  adapter: Awaited<ReturnType<typeof createFixture>>['adapter'],
): Promise<void> {
  await expectResolved(
    adapter.resolve({ storageId: 'primary', bucket: 'media', path: '/hero.png', access: 'public' }),
    {
      ok: true,
      data: {
        asset: {
          storageId: 'primary',
          bucket: 'media',
          path: 'hero.png',
          url: 'https://media.s3.eu-central-1.amazonaws.com/hero.png',
          access: 'public',
        },
      },
    },
  );
}

/*** Assert signed URL resolution delegates expiry to the AWS signer. */
async function expectSignedUrl(
  adapter: Awaited<ReturnType<typeof createFixture>>['adapter'],
): Promise<void> {
  await expectResolved(
    adapter.resolve({
      storageId: 'primary',
      bucket: 'media',
      path: '/hero.png',
      expiresInSeconds: 600,
    }),
    {
      ok: true,
      data: {
        asset: {
          storageId: 'primary',
          bucket: 'media',
          path: 'hero.png',
          url: 'https://signed.example/hero.png',
          access: 'signed',
        },
      },
    },
  );
}

it('returns invalid configuration through the neutral port without creating an S3 client', async () => {
  const client = createS3ClientStub();
  mockS3Modules({ client, signedUrlCalls: [] });
  const { createS3StorageAdapter } = await import('./createS3StorageAdapter.js');
  const adapter = createS3StorageAdapter({ region: '', accessKeyId: '', secretAccessKey: '' });

  await expectResolved(adapter.list({ bucket: 'media' }), {
    ok: false,
    error: { code: 'invalid_config', message: 'S3 region is required.' },
  });
  expect(client.clientCalls).toEqual([]);
});
