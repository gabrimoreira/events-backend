import {
  auditEnv,
  awsEnv,
  baseEnv,
  databaseEnv,
  httpEnv,
  messagingEnv,
  parseEnv,
  redisEnv,
  splitList,
  storageConfig,
  storageEnv,
} from '@eventflow/shared/config'
import { z } from 'zod'

const raw = parseEnv(
  z.object({
    ...baseEnv.shape,
    ...httpEnv.shape,
    ...databaseEnv.shape,
    ...redisEnv.shape,
    ...awsEnv.shape,
    ...storageEnv.shape,
    ...auditEnv.shape,
    ...messagingEnv.shape,
    PORT: z.coerce.number().int().positive().default(3002),
  }),
)

export const env = {
  port: raw.PORT,
  isDev: raw.NODE_ENV === 'development',
  logLevel: raw.LOG_LEVEL,
  corsOrigins: splitList(raw.CORS_ORIGIN),
  jwtSecret: raw.JWT_SECRET,
  databaseUrl: raw.DATABASE_URL,
  redisUrl: raw.REDIS_URL,
  dynamo: { region: raw.AWS_REGION, endpoint: raw.DYNAMODB_ENDPOINT },
  storage: storageConfig(raw),
  auditTable: raw.AUDIT_TABLE,
  auditLogReads: raw.AUDIT_LOG_READS,
  rabbitmqUrl: raw.RABBITMQ_URL,
} as const
