import Fastify, { LogController } from 'fastify'
import rateLimit from '@fastify/rate-limit'
import fastifyStatic from '@fastify/static'
import { fileURLToPath } from 'node:url'
import {
  compileContour,
  compilerReady,
  snapshotExpired,
} from '../../packages/application/compile.ts'
import {
  compileRequest,
  concavity,
  example,
} from '../../packages/contracts/compile.ts'
import type { Plan, Snapshot, Study } from '../../packages/contracts/compile.ts'
import { liveSnapshot } from '../../packages/protocol/pools.ts'
import { getAddress, isAddress } from 'viem'
import { z } from 'zod'
import { registerCommittee } from './committee.ts'
import {
  prepareWallet,
  walletReceiptRequest,
} from '../../packages/contracts/wallet.ts'
import {
  readWalletReceipt,
  reviewSepolia,
  WalletRefusal,
} from '../../packages/protocol/sepolia-wallet.ts'

const profile = process.env.CONTOUR_PROFILE || 'public'
const host = process.env.HOST ?? '127.0.0.1'
if (profile !== 'public' && profile !== 'operator')
  throw Error('Choose a valid Contour profile.')
if (
  profile === 'public' &&
  [
    'HEDERA_OPERATOR_ID',
    'HEDERA_OPERATOR_ECDSA_KEY',
    'HEDERA_EVM_PRIVATE_KEY',
    'CONTOUR_OPERATOR_CODE',
    'JOURNAL_PATH',
  ].some((name) => process.env[name])
)
  throw Error(
    'Operator credentials and journal configuration require the private operator profile.',
  )
if (profile === 'operator' && host !== '127.0.0.1' && host !== '::1')
  throw Error('The operator server must bind to loopback.')

const app = Fastify({
  bodyLimit: 8192,
  logger: true,
  logController: new LogController({ disableRequestLogging: true }),
})
await app.register(rateLimit, { global: false })
if (process.env.CONTOUR_SERVE_STUDIO === '1') {
  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../studio/dist', import.meta.url)),
    wildcard: false,
  })
  app.get('/studio', async (_request, reply) => reply.sendFile('index.html'))
  app.get('/studio/', async (_request, reply) => reply.sendFile('index.html'))
}

app.get('/healthz', async (_request, reply) => {
  const ready = await compilerReady()
  return reply.code(ready ? 200 : 503).send({ ready })
})

const snapshots = new Map<string, Snapshot>()
const walletPlans = new Map<
  string,
  { basis: Snapshot; plan: Plan; study: Study }
>()
function findBasis(id: string) {
  if (id === example.id) return example
  if (id === concavity.id) return concavity
  return snapshots.get(id)
}

function registerPlan(basis: Snapshot, plan: Plan, study: Study) {
  if (
    basis.market !== 'sepolia' ||
    basis.balances !== 'account' ||
    !plan.positions.length
  )
    return
  const key = basis.id + ':' + plan.planId
  walletPlans.delete(key)
  walletPlans.set(key, { basis, plan, study })
  if (walletPlans.size > 256) {
    const oldest = walletPlans.keys().next()
    if (!oldest.done) walletPlans.delete(oldest.value)
  }
}

const operator =
  profile === 'operator'
    ? await (await import('./agent.ts')).registerAgent(app)
    : undefined
app.get('/api/operator-status', async () => ({ enabled: Boolean(operator) }))
registerCommittee(app, findBasis, registerPlan, operator)
const liveQuery = z.strictObject({
  market: z.enum(['sepolia', 'hedera']),
  address: z
    .string()
    .refine((value) => isAddress(value))
    .optional(),
  invert: z.enum(['true', 'false']).optional(),
})
let reading = 0
app.get(
  '/api/snapshot',
  { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } },
  async (request, reply) => {
    const query = liveQuery.safeParse(request.query)
    if (!query.success)
      return reply
        .code(400)
        .send({ message: 'Choose a supported pool and valid EVM address.' })
    if (reading >= 4)
      return reply
        .code(503)
        .send({ message: 'Pool reads are busy. Try again.' })
    reading += 1
    try {
      const { market, address, invert } = query.data
      const result = await liveSnapshot(
        market,
        address ? getAddress(address) : undefined,
        invert === 'true',
      )
      for (const [id, basis] of snapshots) {
        if (snapshotExpired(basis)) snapshots.delete(id)
      }
      while (snapshots.size >= 128) {
        const first = snapshots.keys().next()
        if (!first.done) snapshots.delete(first.value)
      }
      snapshots.set(result.id, result)
      return reply.header('Cache-Control', 'no-store').send(result)
    } catch {
      return reply.code(503).send({
        message: 'Pool data unavailable. Retry or open the Example workspace.',
      })
    } finally {
      reading -= 1
    }
  },
)

let compiling = 0
app.post(
  '/api/compile',
  { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
  async (request, reply) => {
    const body = compileRequest.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({
        message: body.error.issues[0]?.message ?? 'Enter valid study values.',
      })
    }
    if (compiling >= 4) {
      return reply
        .code(503)
        .send({ message: 'Compiler busy. Try compiling again.' })
    }
    compiling += 1
    try {
      const basis = findBasis(body.data.snapshotId)
      if (!basis)
        return reply
          .code(409)
          .send({ message: 'Pool snapshot expired. Refresh to recompile.' })
      const result = await compileContour(body.data, basis)
      const plan = result.alternatives[body.data.ceiling]
      if (plan.status === 'compiled') registerPlan(basis, plan, body.data)
      return result
    } finally {
      compiling -= 1
    }
  },
)

let walletReads = 0
app.post(
  '/api/wallet/review',
  { config: { rateLimit: { max: 24, timeWindow: '1 minute' } } },
  async (request, reply) => {
    const body = prepareWallet.safeParse(request.body)
    if (!body.success)
      return reply.code(400).send({
        message: 'Choose a current compiled plan or valid position IDs.',
      })
    const { account, kind } = body.data
    let action
    if (kind === 'mint') {
      const design = walletPlans.get(
        body.data.snapshotId + ':' + body.data.planId,
      )
      if (!design || snapshotExpired(design.basis))
        return reply.code(409).send({
          message:
            'The compiled plan expired. Refresh pool data and review again.',
        })
      action = { kind, design }
    } else {
      action = { kind, ids: body.data.ids }
    }
    if (walletReads >= 4)
      return reply
        .code(503)
        .send({ message: 'Sepolia reads are busy. Try again.' })
    walletReads += 1
    try {
      return reply
        .header('Cache-Control', 'no-store')
        .send(await reviewSepolia(getAddress(account), action))
    } catch (error) {
      return error instanceof WalletRefusal
        ? reply.code(409).send({ message: error.message })
        : reply.code(503).send({
            message:
              'Sepolia validation or simulation failed. Refresh pool data and try again.',
          })
    } finally {
      walletReads -= 1
    }
  },
)

app.post(
  '/api/wallet/reconcile',
  { config: { rateLimit: { max: 24, timeWindow: '1 minute' } } },
  async (request, reply) => {
    const body = walletReceiptRequest.safeParse(request.body)
    if (!body.success)
      return reply
        .code(400)
        .send({ message: 'Enter a valid Sepolia transaction hash.' })
    try {
      return reply
        .header('Cache-Control', 'no-store')
        .send(await readWalletReceipt(body.data))
    } catch (error) {
      return error instanceof WalletRefusal
        ? reply.code(409).send({ message: error.message })
        : reply.code(503).send({
            message: 'Sepolia confirmation is unavailable. Check again.',
          })
    }
  },
)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close()
  })
}

await app.listen({
  port: Number(process.env.PORT ?? '4174'),
  host,
})
