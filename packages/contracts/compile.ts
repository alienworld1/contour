import { z } from 'zod'

export const example = {
  id: 'commons-example-v1',
  name: 'The Commons',
  provenance: 'synthetic',
  base: { symbol: 'BASE', decimals: 8, amount: '100' },
  quote: { symbol: 'QUOTE', decimals: 6, amount: '10000' },
  spotPrice: '100',
  feeBps: 30,
  tickSpacing: 60,
  ticks: [-2400, 2400],
  domain: [70, 130],
  checkpointPrices: [75, 125],
  maxPositions: 1,
} as const

export const decimalPattern = '(0|[1-9][0-9]{0,5})([.][0-9]{1,2})?'
const decimal = z.string().regex(new RegExp('^' + decimalPattern + '$'))
const checkpoint = z.strictObject({ target: decimal, exact: z.boolean() })

export const compileRequest = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.int().min(0).max(2_147_483_647),
  snapshotId: z.literal(example.id),
  reserve: decimal,
  checkpoints: z.tuple([checkpoint, checkpoint]),
})

export type CompileRequest = z.infer<typeof compileRequest>

export const initialRequest: CompileRequest = {
  schemaVersion: 1,
  revision: 0,
  snapshotId: example.id,
  reserve: '4500',
  checkpoints: [
    { target: '16950', exact: false },
    { target: '22000', exact: false },
  ],
}

const resultIdentity = {
  schemaVersion: z.literal(1),
  revision: compileRequest.shape.revision,
  snapshotId: compileRequest.shape.snapshotId,
  purpose: z.literal('evaluation-only'),
}

export const compileResult = z.discriminatedUnion('status', [
  z.strictObject({
    ...resultIdentity,
    status: z.literal('compiled'),
    startingValue: z.number().nonnegative(),
    maxError: z.number().nonnegative(),
    freeBase: z.number().nonnegative(),
    freeQuote: z.number().nonnegative(),
    position: z
      .strictObject({
        lowerPrice: z.number().positive(),
        upperPrice: z.number().positive(),
        liquidity: z.number().positive(),
        baseCommitted: z.number().nonnegative(),
        quoteCommitted: z.number().nonnegative(),
      })
      .nullable(),
    checkpoints: z
      .array(
        z.strictObject({
          price: z.number().positive(),
          target: z.number().nonnegative(),
          compiled: z.number().nonnegative(),
          difference: z.number(),
        }),
      )
      .length(example.checkpointPrices.length),
    curve: z
      .array(
        z.strictObject({
          price: z.number().positive(),
          hold: z.number().nonnegative(),
          compiled: z.number().nonnegative(),
        }),
      )
      .min(3)
      .max(200),
  }),
  z.strictObject({
    ...resultIdentity,
    status: z.enum(['infeasible', 'unavailable']),
    reason: z.string().min(1),
  }),
])

export type CompileResult = z.infer<typeof compileResult>

// The hold reference values the fixed Example holdings at a study price.
export function exampleHoldValue(price: number) {
  return price * Number(example.base.amount) + Number(example.quote.amount)
}
