import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { hederaId } from '../../packages/contracts/agent.ts'
import { openAgentJournal } from '../../packages/application/agent-journal.ts'
import { createAgentExecution } from '../../packages/application/agent-execution.ts'
import {
  AgentRefusal,
  createHederaAgent,
} from '../../packages/protocol/hedera-agent.ts'

const hash = (value: string) => createHash('sha256').update(value).digest()
const keyConfig = z.object({
  account: hederaId,
  topic: hederaId,
  key: z.string().regex(/^(0x)?[a-f\d]{64}$/i),
  capability: z.string().min(24).max(200),
  journal: z.string().min(1),
})
const idParams = z.object({ id: z.uuid() })
const actionBody = z.strictObject({
  action: z.enum(['revoke', 'check', 'resume', 'audit', 'remove']),
  review: z.uuid().optional(),
})

export async function registerAgent(app: FastifyInstance) {
  const env = process.env
  const config = keyConfig.safeParse({
    account: env.HEDERA_OPERATOR_ID,
    topic: env.HCS_TOPIC_ID,
    key: env.HEDERA_OPERATOR_ECDSA_KEY,
    capability: env.CONTOUR_OPERATOR_CODE,
    journal: env.JOURNAL_PATH,
  })
  if (!config.success)
    throw Error(
      'Configure the Hedera operator ID, ECDSA key, HCS topic, operator code and private journal.',
    )
  const journal = openAgentJournal(config.data.journal)
  const { account, topic, key, capability } = config.data
  const chain = await createHederaAgent(
    { account, topic },
    key.replace(/^0x/i, ''),
  ).catch((error: unknown) => {
    journal.close()
    throw error instanceof AgentRefusal
      ? error
      : Error('Hedera Testnet operator validation unavailable.')
  })
  const operator = createAgentExecution(chain, journal)
  const authorized = (request: FastifyRequest) => {
    const code = request.headers['x-contour-operator']
    return (
      (request.ip === '127.0.0.1' || request.ip === '::1') &&
      typeof code === 'string' &&
      timingSafeEqual(hash(capability), hash(code))
    )
  }
  app.addHook('onClose', async () => operator.close())
  await app.register(
    async (routes) => {
      routes.addHook('preHandler', async (request, reply) => {
        reply.header('Cache-Control', 'no-store')
        if (!authorized(request))
          return reply
            .code(403)
            .send({ message: 'Enter the private operator code.' })
      })
      routes.setErrorHandler((error, _request, reply) => {
        if (error instanceof z.ZodError)
          return reply.code(400).send({
            message: 'Enter valid operator limits or position references.',
          })
        if (error instanceof AgentRefusal)
          return reply.code(409).send({ message: error.message })
        return reply.code(503).send({
          message: 'Operator validation is temporarily unavailable. Retry.',
        })
      })
      routes.get('/account', async () => operator.identity)
      routes.get('/activity', async () => operator.list())
      routes.get('/activity/:id', async (request) =>
        operator.view(idParams.parse(request.params).id),
      )
      routes.post('/activity/:id', async (request, reply) => {
        const { id } = idParams.parse(request.params)
        const { action, review } = actionBody.parse(request.body)
        if (action === 'revoke') return operator.revoke(id)
        return reply.code(202).send(operator.startAction(id, action, review))
      })
      routes.post('/review/:id', async (request) => {
        const { id } = idParams.parse(request.params)
        const { serial } = z
          .strictObject({ serial: z.string().regex(/^[1-9]\d{0,17}$/) })
          .parse(request.body)
        return operator.review(id, serial)
      })
    },
    { prefix: '/api/agent' },
  )
  return { ...operator, authorized }
}
export type Operator = Awaited<ReturnType<typeof registerAgent>>
