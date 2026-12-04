import { z } from 'zod'

const quantity = z.number().nonnegative()
const price = z.number().positive()
const raw = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
const rawDelta = z.string().regex(/^-?(0|[1-9][0-9]{0,38})$/)
export const amount = z.string().regex(/^(0|[1-9][0-9]{0,14})(\.[0-9]{1,18})?$/)
const tick = z.int().min(-887272).max(887272)
export const ceilings = [0, 1, 2, 3] as const
const ceiling = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
])
export const marketId = z.enum(['example', 'concavity', 'sepolia', 'hedera'])
export const snapshotMaxAgeMs = 240_000

export const interval = z.object({
  lower: price,
  upper: price,
  liquidity: quantity,
})
const token = z.object({
  symbol: z.string(),
  decimals: z.int().min(0).max(18),
  raw,
})
export const snapshot = z.object({
  id: z.string().min(1).max(80),
  market: marketId,
  provenance: z.enum(['synthetic', 'live pool']),
  reference: z.string(),
  observedAt: z.iso.datetime().nullable(),
  balances: z.enum(['example', 'account']),
  base: token,
  quote: token,
  account: z.string().nullable(),
  gas: z.object({ symbol: z.string(), amount: z.string() }).nullable(),
  baseIsToken0: z.boolean(),
  sqrtPriceX96: raw,
  spot: price,
  feePpm: z.int().min(0).max(999999).nullable(),
  tickSpacing: z.int().positive(),
  domain: z.tuple([price, price]),
  coverage: z
    .object({
      lowerTick: tick,
      upperTick: tick,
      currentTick: tick,
      active: raw,
      initialized: z.array(z.object({ tick, net: rawDelta })).max(512),
    })
    .nullable(),
  existing: z.array(interval).max(513).nullable(),
  liveQuote: z
    .object({
      direction: z.enum(['base', 'quote']),
      inputRaw: raw,
      outputRaw: raw,
      inputSymbol: z.string(),
      outputSymbol: z.string(),
      inputDecimals: z.int().min(0).max(18),
      outputDecimals: z.int().min(0).max(18),
    })
    .nullable()
    .optional(),
})
export type Snapshot = z.infer<typeof snapshot>

export const depthRequirement = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({
    kind: z.literal('trade'),
    direction: z.enum(['base', 'quote', 'both']),
    baseInput: amount,
    quoteInput: amount,
    maxMove: z.number().positive().lt(100),
  }),
  z.strictObject({
    kind: z.literal('band'),
    lower: price,
    upper: price,
    minimum: quantity,
  }),
])
const checkpoint = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  price,
  target: amount,
  pinned: z.boolean(),
  tolerance: amount,
})
export const study = z.strictObject({
  reserve: amount,
  checkpoints: z.array(checkpoint).max(12),
  ceiling,
  depth: depthRequirement,
})
export const validStudy = study.superRefine(({ checkpoints, depth }, ctx) => {
  if (
    new Set(checkpoints.map((point) => point.price)).size !==
      checkpoints.length ||
    new Set(checkpoints.map((point) => point.id)).size !== checkpoints.length
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Checkpoint prices and identifiers must be distinct.',
    })
  }
  if (depth.kind === 'band' && depth.lower >= depth.upper) {
    ctx.addIssue({
      code: 'custom',
      message: 'Enter an increasing liquidity band.',
    })
  }
  if (
    depth.kind === 'trade' &&
    ((depth.direction !== 'quote' && Number(depth.baseInput) === 0) ||
      (depth.direction !== 'base' && Number(depth.quoteInput) === 0))
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Enter a positive input for each trade direction.',
    })
  }
})
export const compileRequest = validStudy.safeExtend({
  schemaVersion: z.literal(2),
  revision: z.int().min(0).max(2_147_483_647),
  snapshotId: z.string().min(1).max(80),
})
export type Study = z.infer<typeof study>
export type CompileRequest = z.infer<typeof compileRequest>

export const tickRange = z.tuple([tick, tick])
export const candidate = z.object({
  ticks: tickRange,
  lower: price,
  upper: price,
})
export const position = candidate.extend({
  liquidity: price,
  liquidityRaw: raw,
  baseRaw: raw,
  quoteRaw: raw,
})
const category = z.enum([
  'geometry',
  'assets',
  'liquidity',
  'resolution',
  'rounding',
  'unsupported',
  'stale',
  'timeout',
  'solver',
])
export const diagnosis = z.object({
  shortfallQuote: z.number().positive().optional(),
  shortfallBase: z.number().positive().optional(),
  maxReserveQuote: z.number().nonnegative().optional(),
  achievableMovePct: z.number().positive().optional(),
  achievableBandLiquidity: z.number().nonnegative().optional(),
  minCeilingNeeded: ceiling.optional(),
})
export type Diagnosis = z.infer<typeof diagnosis>
export const failure = z.object({
  status: z.enum(['infeasible', 'unavailable']),
  category,
  reason: z.string().min(1),
  diagnosis: diagnosis.optional(),
})
const trade = z.object({
  direction: z.enum(['base', 'quote']),
  input: quantity,
  fee: quantity,
  existingCapacity: quantity,
  proposedCapacity: quantity,
  terminal: price,
  move: quantity,
  holdMove: quantity.nullable().optional(),
  averagePrice: price.nullable(),
})
export const plan = z.object({
  status: z.literal('compiled'),
  planId: z.string(),
  maxError: quantity,
  continuousError: quantity,
  freeBase: quantity,
  freeQuote: quantity,
  freeBaseRaw: raw,
  freeQuoteRaw: raw,
  positions: z.array(position).max(3),
  checkpoints: z
    .array(
      z.object({
        id: z.string(),
        compiled: quantity,
        difference: z.number(),
      }),
    )
    .max(12),
  curve: z
    .array(
      z.object({
        price,
        hold: quantity,
        compiled: quantity,
      }),
    )
    .min(3),
  proposed: z
    .array(
      interval.extend({
        baseOffset: z.number(),
        quoteOffset: z.number(),
        active: z.int().min(0).max(3),
      }),
    )
    .min(1)
    .max(7),
  trades: z.array(trade).max(2),
  bandMinimum: quantity.nullable(),
  bandLower: price.nullable(),
  bandUpper: price.nullable(),
})
export const alternative = z.union([plan, failure])
export const compileResult = z.object({
  schemaVersion: z.literal(2),
  revision: compileRequest.shape.revision,
  snapshotId: compileRequest.shape.snapshotId,
  purpose: z.literal('evaluation-only'),
  solveMs: quantity,
  candidates: z.array(candidate).max(8),
  alternatives: z.tuple([alternative, alternative, alternative, alternative]),
})
export type CompileResult = z.infer<typeof compileResult>
export type Plan = z.infer<typeof plan>
export type Failure = z.infer<typeof failure>
export type Position = z.infer<typeof position>

export function tokenAmount(token: { raw: string; decimals: number }) {
  return Number(token.raw) / 10 ** token.decimals
}

export function holdValue(basis: Snapshot, price: number) {
  return price * tokenAmount(basis.base) + tokenAmount(basis.quote)
}

const exampleBase = {
  provenance: 'synthetic',
  observedAt: null,
  balances: 'example',
  account: null,
  gas: null,
  baseIsToken0: true,
  sqrtPriceX96: '79228162514264337593543950336',
  feePpm: 3000,
  tickSpacing: 60,
} as const

export const example: Snapshot = {
  ...exampleBase,
  id: 'commons-draft-v3',
  market: 'example',
  reference: 'Local draft',
  base: { symbol: 'TOKEN', decimals: 8, raw: '1000000000' },
  quote: { symbol: 'USDC', decimals: 6, raw: '1000000000' },
  spot: 100,
  domain: [60, 160],
  coverage: null,
  existing: [
    { lower: 60, upper: 82, liquidity: 160 },
    { lower: 82, upper: 118, liquidity: 220 },
    { lower: 118, upper: 160, liquidity: 160 },
  ],
}

export const concavity: Snapshot = {
  ...exampleBase,
  id: 'concavity-example-v2',
  market: 'concavity',
  reference: 'Concavity example',
  base: { symbol: 'BASE', decimals: 6, raw: '8000000' },
  quote: { symbol: 'QUOTE', decimals: 6, raw: '10000000000' },
  spot: 2000,
  sqrtPriceX96: '3543191142285914205922034323214',
  domain: [1500, 3750],
  coverage: null,
  existing: null,
}
