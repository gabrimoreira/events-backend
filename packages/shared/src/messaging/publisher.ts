import { randomUUID } from 'node:crypto'

import { type ChannelModel, type ConfirmChannel, connect } from 'amqplib'

import type { DomainMessage } from '../types'
import type { Logger } from '../utils'
import { assertTopology, DOMAIN_EXCHANGE } from './topology'

interface PublisherOptions {
  url: string
  logger: Logger
}

interface Connection {
  model: ChannelModel
  channel: ConfirmChannel
}

export function createPublisher({ url, logger }: PublisherOptions) {
  let connection: Promise<Connection> | null = null

  const open = async (): Promise<Connection> => {
    const model = await connect(url)
    const reset = () => {
      connection = null
    }
    model.on('error', (error: Error) => logger.error({ err: error }, 'rabbitmq connection error'))
    model.on('close', reset)
    const channel = await model.createConfirmChannel()
    channel.on('close', reset)
    await assertTopology(channel)
    return { model, channel }
  }

  const getConnection = (): Promise<Connection> => {
    connection ??= open().catch((error: unknown) => {
      connection = null
      throw error
    })
    return connection
  }

  return {
    async publish(message: DomainMessage): Promise<void> {
      const { channel } = await getConnection()
      const messageId = randomUUID()
      channel.publish(DOMAIN_EXCHANGE, message.type, Buffer.from(JSON.stringify(message)), {
        persistent: true,
        contentType: 'application/json',
        type: message.type,
        messageId,
        timestamp: Math.floor(Date.now() / 1000),
      })
      await channel.waitForConfirms()
      logger.info({ type: message.type, messageId }, 'message published')
    },

    async ping(): Promise<void> {
      await getConnection()
    },

    async close(): Promise<void> {
      const current = connection
      connection = null
      if (current) await (await current).model.close().catch(() => undefined)
    },
  }
}

export type Publisher = ReturnType<typeof createPublisher>
