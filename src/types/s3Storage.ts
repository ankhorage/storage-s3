/*** Configure the existing S3 service and bucket credentials for a storage adapter. */
export interface S3StorageAdapterConfig {
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly bucket?: string;
}
