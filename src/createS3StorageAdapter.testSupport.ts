import { mock } from 'bun:test';

interface S3ClientCall {
  readonly config: unknown;
}

interface S3Command {
  readonly kind: string;
  readonly input: Record<string, unknown>;
}

interface S3ClientStub {
  readonly calls: S3Command[];
  readonly responses: Record<string, unknown>;
  readonly clientCalls: S3ClientCall[];
}

interface SignedUrlCall {
  readonly command: S3Command;
  readonly options: unknown;
}

/*** Build a deterministic S3 command client for adapter unit tests. */
export function createS3ClientStub(): S3ClientStub {
  return { calls: [], responses: {}, clientCalls: [] };
}

/*** Replace the AWS SDK modules with command-recording unit-test doubles. */
export function mockS3Modules(params: {
  readonly client: S3ClientStub;
  readonly signedUrlCalls: SignedUrlCall[];
}): void {
  void mock.module('@aws-sdk/client-s3', () => ({
    S3Client: class {
      constructor(config: unknown) {
        params.client.clientCalls.push({ config });
      }

      send(command: S3Command): Promise<unknown> {
        params.client.calls.push(command);
        const response = params.client.responses[command.kind];
        return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
      }
    },
    PutObjectCommand: command('PutObjectCommand'),
    DeleteObjectCommand: command('DeleteObjectCommand'),
    ListObjectsV2Command: command('ListObjectsV2Command'),
    GetObjectCommand: command('GetObjectCommand'),
  }));
  void mock.module('@aws-sdk/s3-request-presigner', () => ({
    getSignedUrl(_client: unknown, command: S3Command, options: unknown) {
      params.signedUrlCalls.push({ command, options });
      const response = params.client.responses.getSignedUrl;
      return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
    },
  }));
}

/*** Create a minimal AWS command constructor that retains command identity and input. */
function command(kind: string) {
  return class {
    readonly kind = kind;
    readonly input: Record<string, unknown>;

    constructor(input: Record<string, unknown>) {
      this.input = input;
    }
  };
}
