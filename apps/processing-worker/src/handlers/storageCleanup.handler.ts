import { DeleteObjectsCommand } from '@aws-sdk/client-s3'
import type { EventDeletedMessage } from '@eventflow/shared/types'

import { env } from '@/config/env'
import { OUTPUT } from '@/constants'
import type { WorkerContext } from '@/context'

const DELETE_BATCH = 1000

const ALLOWED_PREFIXES = [`${OUTPUT.bannerPrefix}/`, `${OUTPUT.ticketPdfPrefix}/`]

export async function handleEventDeleted(
  message: EventDeletedMessage,
  { s3, audit, logger }: WorkerContext,
) {
  const keys = [...new Set(message.keys)].filter((key) =>
    ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix)),
  )
  const skipped = message.keys.length - keys.length
  if (skipped > 0) {
    logger.warn(
      { eventId: message.eventId, skipped },
      'EVENT_DELETED: ignoring keys outside app prefixes',
    )
  }

  for (let start = 0; start < keys.length; start += DELETE_BATCH) {
    const batch = keys.slice(start, start + DELETE_BATCH)
    const result = await s3.send(
      new DeleteObjectsCommand({
        Bucket: env.storage.bucket,
        Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
      }),
    )
    const failed = result.Errors?.filter((error) => error.Code !== 'NoSuchKey') ?? []
    if (failed.length > 0) {
      throw new Error(
        `Failed to delete ${failed.length} object(s): ${failed.map((e) => `${e.Key} (${e.Code})`).join(', ')}`,
      )
    }
  }

  if (keys.length > 0) {
    await audit.log({
      action: 'DELETE',
      entity: 'EVENT',
      entityId: message.eventId,
      data: { storageCleanup: true, deletedObjects: keys.length },
    })
  }
  logger.info(
    { eventId: message.eventId, objects: keys.length },
    'event files removed from storage',
  )
}
