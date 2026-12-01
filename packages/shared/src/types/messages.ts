export interface OrderPaidMessage {
  type: 'ORDER_PAID'
  orderId: string
  ticketIds: string[]
  occurredAt: string
}

export interface BannerUploadedMessage {
  type: 'BANNER_UPLOADED'
  eventId: string
  key: string
  occurredAt: string
}

export interface EventCancelledMessage {
  type: 'EVENT_CANCELLED'
  eventId: string
  eventTitle: string
  orderIds: string[]
  cancelledTickets: number
  occurredAt: string
}

export interface EventDeletedMessage {
  type: 'EVENT_DELETED'
  eventId: string
  keys: string[]
  occurredAt: string
}

export type DomainMessage =
  OrderPaidMessage | BannerUploadedMessage | EventCancelledMessage | EventDeletedMessage

export type DomainMessageType = DomainMessage['type']
