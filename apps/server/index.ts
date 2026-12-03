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
import type { Snapshot } from '../../packages/contracts/compile.ts'
import { liveSnapshot } from '../../packages/protocol/pools.ts'
import { getAddress, isAddress } from 'viem'
import { z } from 'zod'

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
}

app.get('/healthz', async (_request, reply) => {
  const ready = await compilerReady()
  return reply.code(ready ? 200 : 503).send({ ready })
})

const snapshots = new Map<string, Snapshot>()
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
      const id = body.data.snapshotId
      const basis =
        id === example.id
          ? example
          : id === concavity.id
            ? concavity
            : snapshots.get(id)
      if (!basis)
        return reply
          .code(409)
          .send({ message: 'Pool snapshot expired. Refresh to recompile.' })
      return await compileContour(body.data, basis)
    } finally {
      compiling -= 1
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
  host: process.env.HOST ?? '127.0.0.1',
})
