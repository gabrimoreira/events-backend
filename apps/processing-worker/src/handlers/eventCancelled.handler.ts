import type { EventCancelledMessage } from '@eventflow/shared/types'

import type { WorkerContext } from '@/context'

export async function handleEventCancelled(
  message: EventCancelledMessage,
  { db, audit, logger }: WorkerContext,
) {
  if (message.orderIds.length === 0) {
    logger.info({ eventId: message.eventId }, 'EVENT_CANCELLED: no orders to notify')
    return
  }

  const orders = await db.order.findMany({
    where: { id: { in: message.orderIds } },
    select: { id: true, number: true, customerName: true, customerEmail: true, total: true },
  })

  const byCustomer = new Map<string, { name: string; orders: typeof orders }>()
  for (const order of orders) {
    const entry = byCustomer.get(order.customerEmail) ?? { name: order.customerName, orders: [] }
    entry.orders.push(order)
    byCustomer.set(order.customerEmail, entry)
  }

  for (const [email, { name, orders: customerOrders }] of byCustomer) {
    const refund = customerOrders.reduce((sum, order) => sum + order.total.toNumber(), 0)
    logger.info(
      {
        eventId: message.eventId,
        to: email,
        orders: customerOrders.map((order) => order.number),
        refund,
      },
      `EVENT_CANCELLED: notified ${name} that "${message.eventTitle}" was cancelled (simulated)`,
    )
  }

  for (const order of orders) {
    await audit.log({
      action: 'UPDATE',
      entity: 'ORDER',
      entityId: order.id,
      data: { eventId: message.eventId, notification: 'EVENT_CANCELLED', to: order.customerEmail },
    })
  }

  logger.info(
    {
      eventId: message.eventId,
      customers: byCustomer.size,
      orders: orders.length,
      tickets: message.cancelledTickets,
    },
    'event cancellation notices sent',
  )
}
