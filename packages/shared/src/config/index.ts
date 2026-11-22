import { z } from 'zod'

export const baseEnv = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
})

export const httpEnv = z.object({
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must have at least 16 characters'),
  JWT_TTL_HOURS: z.coerce.number().int().positive().default(168),
})

export const databaseEnv = z.object({
  DATABASE_URL: z.string().min(1),
})

export const redisEnv = z.object({
  REDIS_URL: z.string().default('redis://localhost:6379'),
})

/** Amazon DynamoDB (audit log). Credentials come from the SDK default chain (AWS_* variables). */
export const awsEnv = z.object({
  AWS_REGION: z.string().default('us-east-1'),
  DYNAMODB_ENDPOINT: z.url().optional(),
})

/** Object storage: MinIO when S3_ENDPOINT is set, Amazon S3 otherwise. */
export const storageEnv = z.object({
  S3_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_BUCKET: z.string().min(1),
  /**
   * Base URL of the bucket as seen by the browser. Relative ("/storage/<bucket>") when MinIO is
   * reached through the frontend's nginx proxy, so it works on any host/port.
   */
  S3_PUBLIC_URL: z.string().min(1),
})

export const auditEnv = z.object({
  AUDIT_TABLE: z.string().default('eventflow-audit-log'),
  AUDIT_LOG_READS: z.stringbool().default(false),
})

export const messagingEnv = z.object({
  RABBITMQ_URL: z.string().min(1).default('amqp://eventflow:eventflow@localhost:5672'),
})

export function storageConfig(raw: z.infer<typeof storageEnv>) {
  return {
    region: raw.S3_REGION,
    endpoint: raw.S3_ENDPOINT,
    accessKeyId: raw.S3_ACCESS_KEY,
    secretAccessKey: raw.S3_SECRET_KEY,
    bucket: raw.S3_BUCKET,
    publicUrl: raw.S3_PUBLIC_URL.replace(/\/$/, ''),
  }
}

export function parseEnv<T extends z.ZodType>(schema: T, source: NodeJS.ProcessEnv = process.env) {
  const defined = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''))
  const result = schema.safeParse(defined)
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n')
    throw new Error(`Invalid environment variables:\n${details}`)
  }
  return result.data
}

export function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}
