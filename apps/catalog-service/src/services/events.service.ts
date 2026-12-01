import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import type { AuditLogger } from '@eventflow/shared/audit'
import { CACHE_SCOPE, type Cache } from '@eventflow/shared/cache'
import { ApiError, type AuthUser } from '@eventflow/shared/http'
import { createId, type Logger } from '@eventflow/shared/utils'
import type { Publisher } from '@eventflow/shared/messaging'
import { type DbClient, Prisma } from '@eventflow/db'

import type { EventsService } from './contracts'
import type { Event, EventInput, EventQuery, Paginated } from '@eventflow/shared/types'
import { toEvent } from '@/utils/mappers'
import { env } from '@/config/env'
import { BANNER } from '@/constants'

export interface EventsServiceDeps {
  db: DbClient
  cache: Cache
  s3: S3Client
  audit: AuditLogger
  publisher: Publisher
  logger: Logger
}

const eventInclude = {
  batches: { orderBy: { position: 'asc' as const } },
}

export function createEventsService(_deps: EventsServiceDeps): EventsService {
  return {
    async getEvents(query: EventQuery, actor?: AuthUser): Promise<Paginated<Event>> {
      const cacheKey = `list:${JSON.stringify(query)}:role_${actor?.role ?? 'guest'}`

      return _deps.cache.remember(CACHE_SCOPE.catalog, cacheKey, 60, async () => {
        const { page = 1, pageSize = 12 } = query
        const skip = (page - 1) * pageSize

        const where = buildWhereClause(query, actor)
        const orderBy = buildOrderByClause(query.sort)

        const [total, events] = await _deps.db.$transaction([
          _deps.db.event.count({ where }),
          _deps.db.event.findMany({
            where,
            orderBy,
            skip,
            take: pageSize,
            include: eventInclude,
          }),
        ])

        return {
          items: events.map(toEvent),
          total,
          page,
          pageSize,
          totalPages: Math.ceil(total / pageSize),
        }
      })
    },
    async getEventById(id: string, actor?: AuthUser): Promise<Event> {
      const cacheKey = `detail:${id}:role_${actor?.role ?? 'guest'}`

      return _deps.cache.remember(CACHE_SCOPE.catalog, cacheKey, 60, async () => {
        const event = await _deps.db.event.findUnique({
          where: { id },
          include: eventInclude,
        })
        if (
          !event ||
          event.deletedAt ||
          (actor?.role !== 'admin' && event.status !== 'published')
        ) {
          throw new ApiError('Evento não encontrado', 404, 'EVENT_NOT_FOUND')
        }
        return toEvent(event)
      })
    },
    async getEventCities(): Promise<string[]> {
      return _deps.cache.remember(CACHE_SCOPE.catalog, 'cities', 300, async () => {
        const events = await _deps.db.event.findMany({
          where: { status: 'published', deletedAt: null },
          select: { venueCity: true },
          distinct: ['venueCity'],
          orderBy: { venueCity: 'asc' },
        })
        return events.map((e) => e.venueCity)
      })
    },
    async createEvent(input: EventInput, actor: AuthUser): Promise<Event> {
      if (actor?.role !== 'admin') {
        throw new ApiError('Unauthorized', 403, 'UNAUTHORIZED')
      }

      const { bannerUrl, bannerKey } = await handleBannerUpload(input.bannerUrl, _deps.s3)

      const event = await _deps.db.event.create({
        data: {
          id: createId('evt'),
          title: input.title,
          summary: input.summary,
          description: input.description,
          category: input.category,
          venueCity: input.venue.city,
          venueAddress: input.venue.address,
          venueName: input.venue.name,
          venueState: input.venue.state,
          organizerName: actor.name,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          bannerUrl: bannerUrl,
          status: input.status,
          featured: input.featured,
          tags: [],
          batches: {
            create: input.batches.map((batch, index) => ({
              id: batch.id ?? createId('bat'),
              name: batch.name,
              price: batch.price,
              quantity: batch.quantity,
              startsAt: batch.startsAt,
              endsAt: batch.endsAt,
              position: index,
            })),
          },
        },
        include: eventInclude,
      })

      await _deps.audit.log({
        action: 'CREATE',
        entity: 'EVENT',
        entityId: event.id,
        actorId: actor.id,
        data: {
          title: event.title,
        },
      })

      if (bannerKey) {
        await _deps.publisher.publish({
          type: 'BANNER_UPLOADED',
          eventId: event.id,
          key: bannerKey,
          occurredAt: new Date().toISOString(),
        })
      }

      await _deps.cache.invalidate(CACHE_SCOPE.catalog)

      return toEvent(event)
    },

    async updateEvent(id: string, input: EventInput, actor: AuthUser): Promise<Event> {
      const event = await _deps.db.event.findUnique({
        where: { id: id },
        include: {
          batches: { include: { _count: { select: { orderItems: true, tickets: true } } } },
        },
      })
      if (!event || event.deletedAt) {
        throw new ApiError('Evento não encontrado', 404, 'EVENT_NOT_FOUND')
      }
      if (actor?.role !== 'admin') {
        throw new ApiError('Unauthorized', 403, 'UNAUTHORIZED')
      }
      if (event.status === 'cancelled' && input.status !== 'cancelled') {
        throw new ApiError(
          'Eventos cancelados não podem ser reativados: os ingressos já foram invalidados e os pedidos estornados.',
          409,
          'EVENT_CANCELLED_LOCKED',
        )
      }
      const cancelling = event.status !== 'cancelled' && input.status === 'cancelled'

      const existingBatches = new Map(event.batches.map((batch) => [batch.id, batch]))
      const keptIds = new Set<string>()

      for (const batch of input.batches) {
        const current = batch.id ? existingBatches.get(batch.id) : undefined
        if (!current) continue
        keptIds.add(current.id)
        if (batch.quantity < current.sold) {
          throw new ApiError(
            `O lote "${current.name}" já tem ${current.sold} ingressos vendidos.`,
            400,
            'BATCH_QUANTITY_BELOW_SOLD',
          )
        }
      }

      const removedBatches = event.batches.filter((batch) => !keptIds.has(batch.id))
      const blocked = removedBatches.find(
        (batch) => batch.sold > 0 || batch._count.orderItems > 0 || batch._count.tickets > 0,
      )
      if (blocked) {
        throw new ApiError(
          `O lote "${blocked.name}" já possui vendas e não pode ser removido.`,
          409,
          'BATCH_HAS_SALES',
        )
      }

      const { bannerUrl, bannerKey } = await handleBannerUpload(input.bannerUrl, _deps.s3)

      const { updateEvent, cancelledOrderIds, cancelledTickets } = await _deps.db.$transaction(
        async (tx) => {
          if (removedBatches.length > 0) {
            await tx.ticketBatch.deleteMany({
              where: { id: { in: removedBatches.map((batch) => batch.id) } },
            })
          }

          for (const [index, batch] of input.batches.entries()) {
            const data = {
              name: batch.name,
              price: batch.price,
              quantity: batch.quantity,
              startsAt: batch.startsAt,
              endsAt: batch.endsAt,
              position: index,
            }
            if (batch.id && keptIds.has(batch.id)) {
              await tx.ticketBatch.update({ where: { id: batch.id }, data })
            } else {
              await tx.ticketBatch.create({ data: { ...data, id: createId('bat'), eventId: id } })
            }
          }

          const updated = await tx.event.update({
            where: { id: id },
            data: {
              title: input.title,
              summary: input.summary,
              description: input.description,
              category: input.category,
              venueName: input.venue.name,
              venueCity: input.venue.city,
              venueState: input.venue.state,
              venueAddress: input.venue.address,
              organizerName: event.organizerName,
              startsAt: input.startsAt,
              endsAt: input.endsAt,
              status: input.status,
              featured: input.featured,
              tags: event.tags,
              bannerUrl: bannerUrl,
              ...(bannerKey && { bannerVariants: Prisma.DbNull }),
            },
            include: eventInclude,
          })

          if (!cancelling) {
            return { updateEvent: updated, cancelledOrderIds: [] as string[], cancelledTickets: 0 }
          }

          const orders = await tx.order.findMany({
            where: { eventId: id, status: { in: ['paid', 'pending'] } },
            select: { id: true },
          })
          const orderIds = orders.map((order) => order.id)
          if (orderIds.length > 0) {
            await tx.order.updateMany({
              where: { id: { in: orderIds } },
              data: { status: 'cancelled', paymentStatus: 'cancelled' },
            })
          }
          const tickets = await tx.ticket.updateMany({
            where: { eventId: id, status: { in: ['valid', 'processing'] } },
            data: { status: 'cancelled' },
          })

          return {
            updateEvent: updated,
            cancelledOrderIds: orderIds,
            cancelledTickets: tickets.count,
          }
        },
      )

      await _deps.audit.log({
        action: 'UPDATE',
        entity: 'EVENT',
        entityId: updateEvent.id,
        actorId: actor.id,
        data: {
          title: updateEvent.title,
          ...(cancelling && {
            status: 'cancelled',
            cancelledOrders: cancelledOrderIds.length,
            cancelledTickets,
          }),
        },
      })

      if (cancelling) {
        try {
          await _deps.publisher.publish({
            type: 'EVENT_CANCELLED',
            eventId: updateEvent.id,
            eventTitle: updateEvent.title,
            orderIds: cancelledOrderIds,
            cancelledTickets,
            occurredAt: new Date().toISOString(),
          })
        } catch (err) {
          _deps.logger.error({ err, eventId: updateEvent.id }, 'failed to publish EVENT_CANCELLED')
        }
        await _deps.cache.invalidate(CACHE_SCOPE.dashboard)
      }

      if (bannerKey) {
        await _deps.publisher.publish({
          type: 'BANNER_UPLOADED',
          eventId: updateEvent.id,
          key: bannerKey,
          occurredAt: new Date().toISOString(),
        })
      }

      await _deps.cache.invalidate(CACHE_SCOPE.catalog)

      return toEvent(updateEvent)
    },
    async deleteEvent(id: string, actor: AuthUser): Promise<void> {
      const event = await _deps.db.event.findUnique({
        where: { id: id },
      })
      if (!event || event.deletedAt) {
        throw new ApiError('Evento não encontrado', 404, 'EVENT_NOT_FOUND')
      }
      if (actor?.role !== 'admin') {
        throw new ApiError('Unauthorized', 403, 'UNAUTHORIZED')
      }

      const ordersCount = await _deps.db.order.count({ where: { eventId: id } })
      const archivable = event.status === 'cancelled' || event.status === 'finished'
      if (ordersCount > 0 && !archivable) {
        throw new ApiError(
          'Este evento já possui pedidos. Altere o status para "Cancelado" antes de excluí-lo.',
          409,
          'EVENT_HAS_ACTIVE_ORDERS',
        )
      }

      const tickets = await _deps.db.ticket.findMany({
        where: { eventId: id, pdfKey: { not: null } },
        select: { pdfKey: true },
      })
      const storageKeys = [
        ...bannerStorageKeys(event.bannerUrl, event.bannerVariants),
        ...tickets.flatMap((ticket) => (ticket.pdfKey ? [ticket.pdfKey] : [])),
      ]

      const archive = () =>
        _deps.db.$transaction([
          _deps.db.event.update({
            where: { id },
            data: { deletedAt: new Date(), bannerUrl: '', bannerVariants: Prisma.DbNull },
          }),
          _deps.db.ticket.updateMany({ where: { eventId: id }, data: { pdfKey: null } }),
        ])

      let archived = ordersCount > 0
      if (archived) {
        await archive()
      } else {
        try {
          await _deps.db.event.delete({ where: { id } })
        } catch (err) {
          if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003')) {
            throw err
          }
          if (!archivable) {
            throw new ApiError(
              'Este evento acabou de receber um pedido. Altere o status para "Cancelado" antes de excluí-lo.',
              409,
              'EVENT_HAS_ACTIVE_ORDERS',
            )
          }
          await archive()
          archived = true
        }
      }

      if (storageKeys.length > 0) {
        try {
          await _deps.publisher.publish({
            type: 'EVENT_DELETED',
            eventId: id,
            keys: storageKeys,
            occurredAt: new Date().toISOString(),
          })
        } catch (err) {
          _deps.logger.error(
            { err, eventId: id, keys: storageKeys.length },
            'failed to publish EVENT_DELETED',
          )
        }
      }

      await _deps.audit.log({
        action: 'DELETE',
        entity: 'EVENT',
        entityId: event.id,
        actorId: actor.id,
        data: {
          title: event.title,
          archived,
          ...(archived && { orders: ordersCount }),
          storageObjects: storageKeys.length,
        },
      })
      await _deps.cache.invalidate(CACHE_SCOPE.catalog)
      if (archived) await _deps.cache.invalidate(CACHE_SCOPE.dashboard)
    },
  }
}

function bannerStorageKeys(bannerUrl: string, bannerVariants: unknown): string[] {
  const base = `${env.storage.publicUrl}/`
  const variants =
    bannerVariants && typeof bannerVariants === 'object'
      ? Object.values(bannerVariants as Record<string, unknown>)
      : []
  return [bannerUrl, ...variants]
    .filter((url): url is string => typeof url === 'string' && url.startsWith(base))
    .map((url) => url.slice(base.length))
    .filter((key) => key.startsWith(`${BANNER.keyPrefix}/`))
}

async function handleBannerUpload(
  bannerInput: string,
  s3: S3Client,
): Promise<{ bannerUrl: string; bannerKey?: string }> {
  if (!bannerInput.startsWith('data:')) {
    return { bannerUrl: bannerInput }
  }

  const match = bannerInput.match(/^data:([a-zA-Z0-9]+\/[a-zA-Z0-9-.+]+);base64,(.+)$/)
  if (!match) {
    throw new ApiError('Formato de imagem inválido', 400, 'INVALID_IMAGE')
  }

  const mimeType = match[1] as string
  const base64Data = match[2] as string
  const buffer = Buffer.from(base64Data, 'base64')
  const extension = mimeType.split('/')[1] || 'png'
  const key = `${BANNER.keyPrefix}/${randomUUID()}.${extension}`

  await s3.send(
    new PutObjectCommand({
      Bucket: env.storage.bucket,
      Key: key,
      Body: buffer,
      ContentType: mimeType,
    }),
  )

  return {
    bannerUrl: `${env.storage.publicUrl}/${key}`,
    bannerKey: key,
  }
}

function buildWhereClause(query: EventQuery, actor?: AuthUser): Prisma.EventWhereInput {
  const { search, category, city, from, priceRange, status, featured } = query
  const where: Prisma.EventWhereInput = { deletedAt: null }

  if (actor?.role !== 'admin') {
    where.status = 'published'
  } else if (status && status !== 'all') {
    where.status = status
  }

  if (category) {
    where.category = category
  }

  if (city) {
    where.venueCity = city
  }

  if (from) {
    where.startsAt = { gte: new Date(from) }
  }

  if (featured !== undefined) {
    where.featured = featured
  }

  if (search) {
    where.OR = [
      { title: { contains: search, mode: 'insensitive' } },
      { summary: { contains: search, mode: 'insensitive' } },
      { venueName: { contains: search, mode: 'insensitive' } },
      { organizerName: { contains: search, mode: 'insensitive' } },
    ]
  }

  if (priceRange) {
    const priceFilters: Record<string, any> = {
      'free-50': { lte: 50 },
      '50-100': { gte: 50, lte: 100 },
      '100-200': { gte: 100, lte: 200 },
      '200-plus': { gte: 200 },
    }

    if (priceFilters[priceRange]) {
      where.batches = {
        some: {
          price: priceFilters[priceRange],
        },
      }
    }
  }

  return where
}

function buildOrderByClause(
  sort?: string,
): Prisma.EventOrderByWithRelationInput | Prisma.EventOrderByWithRelationInput[] {
  switch (sort) {
    case 'recent':
      return { createdAt: 'desc' }
    case 'date':
      return { startsAt: 'asc' }
    case 'price-asc':
    case 'price-desc':
      return { startsAt: 'asc' }
    case 'relevance':
      return [{ featured: 'desc' }, { startsAt: 'asc' }]
    default:
      return { startsAt: 'asc' }
  }
}
