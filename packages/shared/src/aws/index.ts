import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

export interface DynamoOptions {
  region: string
  /** Empty on AWS: the SDK uses the real endpoint and the default credential chain. */
  endpoint?: string
}

export interface StorageOptions {
  region: string
  /** MinIO endpoint (e.g. http://minio:9000). Empty to use Amazon S3. */
  endpoint?: string
  accessKeyId?: string
  secretAccessKey?: string
}

export function createS3Client({ region, endpoint, accessKeyId, secretAccessKey }: StorageOptions) {
  return new S3Client({
    region,
    endpoint,
    forcePathStyle: Boolean(endpoint),
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
  })
}

export function createDynamoClient({ region, endpoint }: DynamoOptions) {
  return DynamoDBDocumentClient.from(new DynamoDBClient({ region, endpoint }), {
    marshallOptions: { removeUndefinedValues: true },
  })
}
