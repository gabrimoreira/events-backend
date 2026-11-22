import type { AuditLogger } from '@eventflow/shared/audit'
import {
  ApiError,
  type AuthOptions,
  parseWith,
  requireAdmin,
  requireAuth,
} from '@eventflow/shared/http'
import { Router } from 'express'
import { z } from 'zod'

const auditQuerySchema = z.object({
  entity: z.enum(['USER', 'EVENT', 'ORDER', 'TICKET']).optional(),
  entityId: z.string().trim().min(1).optional(),
  actorId: z.string().trim().min(1).optional(),
  action: z.enum(['CREATE', 'READ', 'UPDATE', 'DELETE']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
})

export function auditRoutes(audit: AuditLogger, auth: AuthOptions): Router {
  const router = Router()

  // CRUD audit log stored in Amazon DynamoDB
  router.get('/admin/audit-logs', requireAuth(auth), requireAdmin, async (req, res) => {
    const query = parseWith(auditQuerySchema, req.query)
    try {
      res.json(await audit.query(query))
    } catch (error) {
      req.log.error({ err: error }, 'audit log query failed')
      throw new ApiError(
        'Não foi possível consultar o log de auditoria no DynamoDB. Verifique as credenciais AWS.',
        503,
        'AUDIT_UNAVAILABLE',
      )
    }
  })

  return router
}
