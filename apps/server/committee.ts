import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { agentEnvelope } from '../../packages/contracts/agent.ts'
import type { Operator } from './agent.ts'
import {
  committeeRequest,
  parseMandateRequest,
} from '../../packages/contracts/committee.ts'
import type { CommitteeRun } from '../../packages/contracts/committee.ts'
import type { Plan, Snapshot, Study } from '../../packages/contracts/compile.ts'
import {
  budget,
  deliberate,
  interpretMandate,
  newRun,
} from '../../packages/application/committee.ts'
import { snapshotExpired } from '../../packages/application/compile.ts'
import {
  geminiFromEnv,
  providerMessage,
} from '../../packages/application/gemini.ts'

const dayMs = 86_400_000
const expiresIn = 20 * 60_000
const digest = (value: string) => createHash('sha256').update(value).digest()

export function registerCommittee(
  app: FastifyInstance,
  findBasis: (id: string) => Snapshot | undefined,
  registerPlan: (basis: Snapshot, plan: Plan, study: Study) => void,
  operator?: Operator,
) {
  const model = geminiFromEnv()
  const code = process.env.CONTOUR_COMMITTEE_CODE?.trim()
  const host = process.env.HOST ?? '127.0.0.1'
  const local = host === '127.0.0.1' || host === '::1'
  const enabled = Boolean(model && (local || code))
  const configuredLimit = Number(
    process.env.CONTOUR_COMMITTEE_DAILY_CALLS?.trim() || '60',
  )
  const dailyLimit =
    Number.isSafeInteger(configuredLimit) && configuredLimit >= 0
      ? configuredLimit
      : 60
  const runs = new Map<
    string,
    { run: CommitteeRun; expires: number; private: boolean }
  >()
  let busy = false
  let day = Math.floor(Date.now() / dayMs)
  let used = 0

  function gate(request: FastifyRequest, reply: FastifyReply, limit: number) {
    if (!enabled || !model) {
      reply
        .code(503)
        .send({ message: 'Committee is unavailable. Continue in Studio.' })
      return false
    }
    const supplied = request.headers['x-contour-access']
    if (
      code &&
      (typeof supplied !== 'string' ||
        !timingSafeEqual(digest(code), digest(supplied)))
    ) {
      reply.code(403).send({ message: 'Enter a valid Committee access code.' })
      return false
    }
    if (busy) {
      reply.code(429).send({
        message: 'A Committee request is already running. Try again shortly.',
      })
      return false
    }
    const today = Math.floor(Date.now() / dayMs)
    if (today !== day) {
      day = today
      used = 0
    }
    if (used + limit > dailyLimit) {
      reply.code(429).send({ message: 'Committee quota reached for today.' })
      return false
    }
    return true
  }

  app.get('/api/committee/status', async (_request, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .send({ enabled, accessCode: Boolean(code) }),
  )

  app.post(
    '/api/mandate/parse',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = parseMandateRequest.safeParse(request.body)
      if (!body.success)
        return reply
          .code(400)
          .send({ message: 'Describe the mandate in 8 to 1,200 characters.' })
      const basis = findBasis(body.data.snapshotId)
      if (!basis || snapshotExpired(basis))
        return reply
          .code(409)
          .send({ message: 'Pool snapshot expired. Refresh pool data.' })
      if (!gate(request, reply, 1) || !model) return reply
      busy = true
      used++
      try {
        return reply
          .header('Cache-Control', 'no-store')
          .send(await interpretMandate(model, basis, body.data.description))
      } catch (error) {
        return reply.code(503).send({ message: providerMessage(error) })
      } finally {
        busy = false
      }
    },
  )

  app.post(
    '/api/committee',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const collection = z
        .object({ authorization: agentEnvelope.optional() })
        .passthrough()
        .safeParse(request.body)
      if (!collection.success)
        return reply.code(400).send({ message: 'Enter valid operator limits.' })
      const { authorization, ...mandate } = collection.data
      const body = committeeRequest.safeParse(mandate)
      if (!body.success)
        return reply.code(400).send({
          message:
            body.error.issues[0]?.message ?? 'Enter a valid confirmed mandate.',
        })
      const basis = findBasis(body.data.design.snapshotId)
      if (!basis || snapshotExpired(basis))
        return reply
          .code(409)
          .send({ message: 'Pool snapshot expired. Refresh pool data.' })
      if (!gate(request, reply, budget.modelRequests) || !model) return reply

      const now = Date.now()
      for (const [id, value] of runs) if (value.expires <= now) runs.delete(id)
      if (runs.size >= 24)
        return reply
          .code(503)
          .send({ message: 'Committee storage is busy. Try again shortly.' })
      const run = newRun(body.data, basis, model)
      if (authorization) {
        if (!operator?.authorized(request))
          return reply
            .code(403)
            .send({ message: 'Enter the private operator code.' })
        try {
          operator.begin(run, basis, authorization)
        } catch (error) {
          return reply.code(409).send({
            message:
              error instanceof Error
                ? error.message
                : 'Operator authorization failed.',
          })
        }
      }
      runs.set(run.id, {
        run,
        expires: now + expiresIn,
        private: Boolean(authorization),
      })
      busy = true
      void deliberate(run, basis, model)
        .then((completed) => {
          const { decision, plans } = completed
          if (authorization) {
            // Chain operations have their own status and must not hold the model gate.
            void operator
              ?.finish(completed)
              .catch(() =>
                app.log.error('Hedera operator journal update failed.'),
              )
          }
          if (decision?.kind !== 'SELECT') return
          const plan = plans.find(({ planId }) => planId === decision.planId)
          if (plan) registerPlan(basis, plan, body.data.design)
        })
        .finally(() => {
          used += run.usage.requests
          busy = false
        })
      return reply.code(202).header('Cache-Control', 'no-store').send(run)
    },
  )

  app.get(
    '/api/committee/:id',
    { config: { rateLimit: { max: 75, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const key = z.object({ id: z.uuid() }).safeParse(request.params)
      const value = key.success ? runs.get(key.data.id) : undefined
      if (
        !value ||
        value.expires <= Date.now() ||
        (value.private && !operator?.authorized(request))
      )
        return reply
          .code(404)
          .send({ message: 'Committee run expired. Convene again.' })
      return reply.header('Cache-Control', 'no-store').send(value.run)
    },
  )
}
