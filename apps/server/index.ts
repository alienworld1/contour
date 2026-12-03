import Fastify, { LogController } from 'fastify'
import rateLimit from '@fastify/rate-limit'
import fastifyStatic from '@fastify/static'
import { fileURLToPath } from 'node:url'
import {
  compileContour,
  compilerReady,
} from '../../packages/application/compile.ts'
import { compileRequest } from '../../packages/contracts/compile.ts'

const app = Fastify({
  bodyLimit: 2048,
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

let compiling = 0
app.post(
  '/api/compile',
  { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
  async (request, reply) => {
    const body = compileRequest.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({
        message: 'Enter nonnegative amounts with up to two decimal places.',
      })
    }
    if (compiling >= 4) {
      return reply
        .code(503)
        .send({ message: 'Compiler busy. Try compiling again.' })
    }
    compiling += 1
    try {
      return await compileContour(body.data)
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
