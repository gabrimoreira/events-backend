import {
  auditEnv,
  awsEnv,
  baseEnv,
  databaseEnv,
  messagingEnv,
  parseEnv,
  redisEnv,
  storageConfig,
  storageEnv,
} from '@eventflow/shared/config'
import { z } from 'zod'

const raw = parseEnv(
  z.object({
    ...baseEnv.shape,
    ...databaseEnv.shape,
    ...redisEnv.shape,
    ...awsEnv.shape,
    ...storageEnv.shape,
    ...auditEnv.shape,
    ...messagingEnv.shape,
  }),
)

export const env = {
  isDev: raw.NODE_ENV === 'development',
  logLevel: raw.LOG_LEVEL,
  databaseUrl: raw.DATABASE_URL,
  redisUrl: raw.REDIS_URL,
  dynamo: { region: raw.AWS_REGION, endpoint: raw.DYNAMODB_ENDPOINT },
  storage: storageConfig(raw),
  auditTable: raw.AUDIT_TABLE,
  rabbitmqUrl: raw.RABBITMQ_URL,
} as const
