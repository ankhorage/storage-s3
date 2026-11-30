# Public API

## createS3StorageAdapter

Kind: `function`
Module: `src/features/storage/adapters/createS3StorageAdapter.ts`
Source: `src/features/storage/adapters/createS3StorageAdapter.ts:41:1`

Create the provider-neutral storage port implemented by AWS S3.

### Signatures

- `(config: S3StorageAdapterConfig) => StoragePort`
  - config: `S3StorageAdapterConfig`
  - returns: `StoragePort`

## S3StorageAdapterConfig

Kind: `type`
Module: `src/types/s3Storage.ts`
Source: `src/types/s3Storage.ts:2:1`

Configure the existing S3 service and bucket credentials for a storage adapter.

### Members

| Name | Kind | Type | Required | Description |
| --- | --- | --- | --- | --- |
| accessKeyId | property | `string` | yes |  |
| bucket | property | `string \| undefined` | no |  |
| region | property | `string` | yes |  |
| secretAccessKey | property | `string` | yes |  |
| sessionToken | property | `string \| undefined` | no |  |
