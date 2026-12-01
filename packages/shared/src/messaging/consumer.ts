import { setTimeout as sleep } from 'node:timers/promises'

import { type Channel, connect, type ConsumeMessage } from 'amqplib'

import type { DomainMessage, DomainMessageType } from '../types'
import type { Logger } from '../utils'
import { assertTopology, type QueueName } from './topology'

const MESSAGE_TYPES: DomainMessageType[] = [
  'ORDER_PAID',
  'BANNER_UPLOADED',
  'EVENT_CANCELLED',
  'EVENT_DELETED',
]
const RECONNECT_DELAY_MS = 5_000
const RETRY_DELAY_MS = 2_000

interface ConsumerOptions {
  url: string
  queue: QueueName
  logger: Logger
  handle: (message: DomainMessage) => Promise<void>
  signal: AbortSignal
  prefetch?: number
}

class InvalidMessageError extends Error {}

function parseMessage(body: Buffer): DomainMessage {
  let payload: unknown
  try {
    payload = JSON.parse(body.toString('utf8'))
  } catch {
    throw new InvalidMessageError('Message body is not valid JSON')
  }
  const type = payload && typeof payload === 'object' && 'type' in payload ? payload.type : null
  if (!MESSAGE_TYPES.includes(type as DomainMessageType)) {
    throw new InvalidMessageError(`Unknown message type: ${String(type)}`)
  }
  return payload as DomainMessage
}

async function processMessage(
  channel: Channel,
  raw: ConsumeMessage,
  { logger, handle }: Pick<ConsumerOptions, 'logger' | 'handle'>,
): Promise<void> {
  const meta = {
    messageId: raw.properties.messageId as string | undefined,
    deliveryCount: raw.properties.headers?.['x-delivery-count'] as number | undefined,
  }
  try {
    await handle(parseMessage(raw.content))
    channel.ack(raw)
  } catch (error) {
    if (error instanceof InvalidMessageError) {
      logger.error({ err: error, ...meta }, 'invalid message, sending to dead-letter queue')
      channel.nack(raw, false, false)
      return
    }
    logger.error({ err: error, ...meta }, 'message processing failed, requeueing')
    await sleep(RETRY_DELAY_MS)
    channel.nack(raw, false, true)
  }
}

async function runConsumer(options: ConsumerOptions): Promise<void> {
  const { url, queue, logger, signal, prefetch = 5 } = options
  const connection = await connect(url)
  connection.on('error', (error: Error) =>
    logger.error({ err: error }, 'rabbitmq connection error'),
  )

  const inflight = new Set<Promise<void>>()
  try {
    const channel = await connection.createChannel()
    await assertTopology(channel)
    await channel.prefetch(prefetch)

    const stopped = new Promise<void>((resolve) => {
      connection.once('close', () => resolve())
      signal.addEventListener('abort', () => resolve(), { once: true })
    })

    await channel.consume(queue, (raw) => {
      if (!raw) return
      const task = processMessage(channel, raw, options)
        .catch((error: unknown) => logger.error({ err: error }, 'ack/nack failed'))
        .finally(() => inflight.delete(task))
      inflight.add(task)
    })
    logger.info({ queue }, 'consuming queue')

    await stopped
    await Promise.allSettled(inflight)
  } finally {
    await connection.close().catch(() => undefined)
  }
}

export async function consumeQueue(options: ConsumerOptions): Promise<void> {
  const { queue, logger, signal } = options
  while (!signal.aborted) {
    try {
      await runConsumer(options)
    } catch (error) {
      logger.error({ err: error, queue }, 'consumer failed')
    }
    if (signal.aborted) break
    logger.warn({ queue }, `reconnecting in ${RECONNECT_DELAY_MS / 1000}s`)
    await sleep(RECONNECT_DELAY_MS, undefined, { signal }).catch(() => undefined)
  }
  logger.info({ queue }, 'consumer stopped')
}
