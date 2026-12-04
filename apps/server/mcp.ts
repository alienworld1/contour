import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { getAddress, isAddress } from 'viem'
import { z } from 'zod'
import { compileContour } from '../../packages/application/compile.ts'
import { bindBlueprint, blueprint } from '../../packages/contracts/blueprint.ts'
import {
  compileRequest,
  compileResult,
  concavity,
  example,
  interval,
  snapshot,
} from '../../packages/contracts/compile.ts'
import type { Snapshot } from '../../packages/contracts/compile.ts'
import { humanPrice } from '../../packages/protocol/math.ts'
import { liveSnapshot } from '../../packages/protocol/pools.ts'

const supplied = z
  .strictObject({
    ...snapshot.pick({
      id: true,
      market: true,
      base: true,
      quote: true,
      baseIsToken0: true,
      sqrtPriceX96: true,
      spot: true,
      feePpm: true,
      tickSpacing: true,
      domain: true,
      existing: true,
    }).shape,
    id: z.string().regex(/^[a-zA-Z0-9-]{1,80}$/),
    base: z.strictObject({
      ...snapshot.shape.base.shape,
      symbol: z.string().regex(/^[A-Za-z0-9]{1,12}$/),
    }),
    quote: z.strictObject({
      ...snapshot.shape.quote.shape,
      symbol: z.string().regex(/^[A-Za-z0-9]{1,12}$/),
    }),
    tickSpacing: z.int().min(1).max(32767),
    existing: z.array(z.strictObject(interval.shape)).max(513).nullable(),
  })
  .refine(
    ({ domain, spot, sqrtPriceX96, existing, base, quote, baseIsToken0 }) =>
      domain[0] < spot &&
      spot < domain[1] &&
      BigInt(sqrtPriceX96) >= 4295128739n &&
      BigInt(sqrtPriceX96) <
        1461446703485210103287273052203988822378723970342n &&
      Math.abs(
        humanPrice(sqrtPriceX96, { base, quote, baseIsToken0 }) / spot - 1,
      ) <= 1e-9 &&
      BigInt(base.raw) < 1n << 128n &&
      BigInt(quote.raw) < 1n << 128n &&
      (existing ?? []).every(
        ({ lower, upper }, index, ranges) =>
          lower < upper && (index === 0 || ranges[index - 1].upper <= lower),
      ),
    'Supply ordered price bounds, valid pool units and non-overlapping liquidity intervals.',
  )

const compileContext = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('example'),
    market: z.enum(['example', 'concavity']).optional(),
  }),
  z.strictObject({
    kind: z.literal('live'),
    market: z.enum(['sepolia', 'hedera']),
    address: z
      .string()
      .refine((value) => isAddress(value))
      .optional(),
    invert: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal('supplied'), snapshot: supplied }),
])

const input = z.strictObject({
  blueprint,
  context: compileContext,
  revision: compileRequest.shape.revision.optional(),
})

async function resolveBasis(
  context: z.infer<typeof compileContext>,
): Promise<Snapshot> {
  if (context.kind === 'example')
    return context.market === 'concavity' ? concavity : example
  if (context.kind === 'supplied')
    return {
      ...context.snapshot,
      provenance: 'synthetic',
      reference: 'Caller-supplied evaluation context',
      balances: 'example',
      observedAt: null,
      account: null,
      gas: null,
      coverage: null,
    }
  return liveSnapshot(
    context.market,
    context.address ? getAddress(context.address) : undefined,
    context.invert ?? false,
  )
}

const server = new McpServer(
  { name: 'contour', version: '1.0.0' },
  { maxToolInputElements: 5000 },
)
let running = false
server.registerTool(
  'compile_contour',
  {
    description:
      'Compile a Contour v1 blueprint in a registered pool or supplied evaluation context. Returns the same evaluation-only result as Studio. Reads public state when requested.',
    inputSchema: input,
    outputSchema: compileResult,
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ blueprint, context, revision }) => {
    if (running) throw Error('Compiler busy. Retry after the active request.')
    running = true
    try {
      let basis: Snapshot
      try {
        basis = await resolveBasis(context)
      } catch {
        throw Error(
          'Pool data unavailable. Retry or supply an evaluation snapshot.',
        )
      }
      let binding: ReturnType<typeof bindBlueprint>
      try {
        binding = bindBlueprint(blueprint, basis)
      } catch {
        throw Error('The blueprint cannot be translated to this context.')
      }
      const request = compileRequest.parse({
        ...binding.study,
        schemaVersion: 2,
        revision: revision ?? 0,
        snapshotId: basis.id,
      })
      const result = await compileContour(request, basis)
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      }
    } finally {
      running = false
    }
  },
)
await server.connect(
  new StdioServerTransport(undefined, undefined, {
    maxBufferSize: 128 * 1024,
  }),
)
