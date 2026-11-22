import { randomUUID } from 'node:crypto'

import {
  type DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  type QueryCommandInput,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb'

import type { Logger } from '../utils'

export type AuditAction = 'CREATE' | 'READ' | 'UPDATE' | 'DELETE'

export type AuditEntity = 'USER' | 'EVENT' | 'ORDER' | 'TICKET'

export interface AuditEntry {
  action: AuditAction
  entity: AuditEntity
  entityId: string
  actorId?: string
  data?: unknown
}

export interface AuditRecord {
  action: AuditAction
  entity: AuditEntity
  entityId: string
  actorId: string
  service: string
  data?: unknown
  timestamp: string
}

export interface AuditQuery {
  entity?: AuditEntity
  entityId?: string
  actorId?: string
  action?: AuditAction
  limit?: number
  cursor?: string
}

export interface AuditPage {
  items: AuditRecord[]
  nextCursor: string | null
}

const encodeCursor = (key?: Record<string, unknown>) =>
  key ? Buffer.from(JSON.stringify(key)).toString('base64url') : null

const decodeCursor = (cursor?: string): Record<string, unknown> | undefined => {
  if (!cursor) return undefined
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

const toRecord = (item: Record<string, unknown>): AuditRecord => ({
  action: item.action as AuditAction,
  entity: item.entity as AuditEntity,
  entityId: String(item.entityId),
  actorId: String(item.actorId),
  service: String(item.service),
  data: item.data,
  timestamp: String(item.timestamp),
})

interface AuditLoggerOptions {
  client: DynamoDBDocumentClient
  tableName: string
  service: string
  logger: Logger
  logReads?: boolean
}

const MAX_STRING_LENGTH = 2_048
const SENSITIVE_KEY = /password|token|secret/i

function sanitize(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_STRING_LENGTH
      ? `${value.slice(0, 64)}… [${value.length} chars omitted]`
      : value
  }
  if (Array.isArray(value)) return value.map(sanitize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        SENSITIVE_KEY.test(key) ? '[redacted]' : sanitize(item),
      ]),
    )
  }
  return value
}

export function createAuditLogger({
  client,
  tableName,
  service,
  logger,
  logReads = false,
}: AuditLoggerOptions) {
  return {
    async log(entry: AuditEntry): Promise<void> {
      if (entry.action === 'READ' && !logReads) return
      const timestamp = new Date().toISOString()
      const data =
        entry.data === undefined ? undefined : sanitize(JSON.parse(JSON.stringify(entry.data)))
      try {
        await client.send(
          new PutCommand({
            TableName: tableName,
            Item: {
              pk: `${entry.entity}#${entry.entityId}`,
              sk: `${timestamp}#${randomUUID()}`,
              action: entry.action,
              entity: entry.entity,
              entityId: entry.entityId,
              actorId: entry.actorId ?? 'system',
              service,
              data,
              timestamp,
            },
          }),
        )
      } catch (error) {
        logger.error({ err: error, audit: { ...entry, data: undefined } }, 'audit log write failed')
      }
    },

    /**
     * Reads the audit log: by resource (pk), by actor (actor-index GSI) or, without a key,
     * a scan of the table. Key queries come newest first.
     */
    async query({
      entity,
      entityId,
      actorId,
      action,
      limit = 25,
      cursor,
    }: AuditQuery): Promise<AuditPage> {
      const filters: string[] = []
      const names: Record<string, string> = {}
      const values: Record<string, unknown> = {}
      if (action) {
        filters.push('#action = :action')
        names['#action'] = 'action'
        values[':action'] = action
      }
      const filter = {
        ...(filters.length ? { FilterExpression: filters.join(' AND ') } : {}),
        ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
      }

      let input: QueryCommandInput | null = null
      if (entity && entityId) {
        input = {
          TableName: tableName,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': `${entity}#${entityId}`, ...values },
          ...filter,
        }
      } else if (actorId) {
        input = {
          TableName: tableName,
          IndexName: 'actor-index',
          KeyConditionExpression: 'actorId = :actorId',
          ExpressionAttributeValues: { ':actorId': actorId, ...values },
          ...filter,
        }
      }

      if (input) {
        const result = await client.send(
          new QueryCommand({
            ...input,
            ScanIndexForward: false,
            Limit: limit,
            ExclusiveStartKey: decodeCursor(cursor),
          }),
        )
        return {
          items: (result.Items ?? []).map(toRecord),
          nextCursor: encodeCursor(result.LastEvaluatedKey),
        }
      }

      if (entity) {
        filters.push('#entity = :entity')
        names['#entity'] = 'entity'
        values[':entity'] = entity
      }
      const result = await client.send(
        new ScanCommand({
          TableName: tableName,
          Limit: limit,
          ExclusiveStartKey: decodeCursor(cursor),
          ...(filters.length
            ? {
                FilterExpression: filters.join(' AND '),
                ExpressionAttributeNames: names,
                ExpressionAttributeValues: values,
              }
            : {}),
        }),
      )
      const items = (result.Items ?? []).map(toRecord)
      items.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      return { items, nextCursor: encodeCursor(result.LastEvaluatedKey) }
    },
  }
}

export type AuditLogger = ReturnType<typeof createAuditLogger>
