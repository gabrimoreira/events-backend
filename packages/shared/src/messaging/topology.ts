import type { Channel } from 'amqplib'

import type { DomainMessageType } from '../types'

export const DOMAIN_EXCHANGE = 'eventflow.domain-events'
export const DEAD_LETTER_EXCHANGE = 'eventflow.dead-letter'

export const QUEUES = {
  ticketJobs: 'eventflow-ticket-jobs',
  imageJobs: 'eventflow-image-jobs',
  notificationJobs: 'eventflow-notification-jobs',
  cleanupJobs: 'eventflow-cleanup-jobs',
} as const

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES]

const BINDINGS: Record<QueueName, DomainMessageType> = {
  [QUEUES.ticketJobs]: 'ORDER_PAID',
  [QUEUES.imageJobs]: 'BANNER_UPLOADED',
  [QUEUES.notificationJobs]: 'EVENT_CANCELLED',
  [QUEUES.cleanupJobs]: 'EVENT_DELETED',
}

const MAX_DELIVERIES = 3

export async function assertTopology(channel: Channel): Promise<void> {
  await channel.assertExchange(DOMAIN_EXCHANGE, 'topic', { durable: true })
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, 'direct', { durable: true })

  for (const [queue, routingKey] of Object.entries(BINDINGS)) {
    const deadLetterQueue = `${queue}-dlq`
    await channel.assertQueue(deadLetterQueue, { durable: true })
    await channel.bindQueue(deadLetterQueue, DEAD_LETTER_EXCHANGE, queue)

    await channel.assertQueue(queue, {
      durable: true,
      arguments: {
        'x-queue-type': 'quorum',
        'x-delivery-limit': MAX_DELIVERIES,
        'x-dead-letter-exchange': DEAD_LETTER_EXCHANGE,
        'x-dead-letter-routing-key': queue,
      },
    })
    await channel.bindQueue(queue, DOMAIN_EXCHANGE, routingKey)
  }
}
