import assert from 'node:assert/strict'
import { arch, cpus, platform } from 'node:os'
import {
  compileContour,
  evaluateFixedPlan,
  quantize,
} from '../packages/application/compile.ts'
import {
  compileRequest,
  example,
  tokenAmount,
} from '../packages/contracts/compile.ts'
import type { Plan } from '../packages/contracts/compile.ts'

const request = compileRequest.parse({
  schemaVersion: 2,
  revision: 0,
  snapshotId: example.id,
  reserve: '400',
  ceiling: 3,
  checkpoints: [
    { id: 'p1', price: 68.8, target: '1593', pinned: false, tolerance: '0' },
    { id: 'p2', price: 85.6, target: '1829', pinned: false, tolerance: '0' },
    { id: 'p3', price: 121.6, target: '2178', pinned: false, tolerance: '0' },
    { id: 'p4', price: 146.8, target: '2324', pinned: false, tolerance: '0' },
  ],
  depth: {
    kind: 'trade',
    direction: 'both',
    baseInput: '0.5',
    quoteInput: '50',
    maxMove: 5,
  },
})

const rawResult = await compileContour(request, example)
function summary(plan: Plan) {
  return {
    planId: plan.planId,
    maxError: plan.maxError,
    freeQuote: plan.freeQuote,
    capitalQuote:
      (tokenAmount(example.base) - plan.freeBase) * example.spot +
      tokenAmount(example.quote) -
      plan.freeQuote,
    positions: plan.positions,
    trades: plan.trades,
  }
}
const [hold, single, , multi] = rawResult.alternatives
assert(
  hold.status === 'compiled' &&
    single.status === 'compiled' &&
    multi.status === 'compiled',
)
assert.equal(hold.positions.length, 0)
assert.equal(single.positions.length, 1)
assert(multi.positions.length > 1)
const holdSummary = summary(hold)
const singleSummary = summary(single)
const multiSummary = summary(multi)
const target = Math.min(singleSummary.capitalQuote, multiSummary.capitalQuote)

// Rescale the selected shapes to the lower of their committed capital amounts.
// Re-evaluate rounded token commitments with the shared compiler and same input.
async function atBudget(plan: Plan, currentCapital: number) {
  const startingFraction = Math.min(1, target / currentCapital)
  let low = Math.max(0, startingFraction - 1e-4)
  let high = Math.min(1, startingFraction + 1e-4)
  const quoteAt = (allocation: NonNullable<ReturnType<typeof quantize>>) => {
    return (
      (Number(BigInt(example.base.raw) - BigInt(allocation.freeBaseRaw)) *
        example.spot) /
        10 ** example.base.decimals +
      Number(BigInt(example.quote.raw) - BigInt(allocation.freeQuoteRaw)) /
        10 ** example.quote.decimals
    )
  }
  let allocation: ReturnType<typeof quantize>
  for (let i = 0; i < 32; i++) {
    const fraction = (low + high) / 2
    const result = quantize(
      example,
      request.reserve,
      plan.positions.map((position) => ({
        candidate: position,
        liquidity: position.liquidity * fraction,
      })),
    )
    assert(result)
    if (quoteAt(result) > target) high = fraction
    else {
      low = fraction
      allocation = result
    }
  }
  assert(allocation)
  const evaluated = await evaluateFixedPlan(example, request, {
    ...allocation,
    planId: plan.planId + '-matched',
    continuousError: plan.continuousError,
  })
  assert(
    evaluated.success,
    'The matched allocation did not satisfy the original mandate.',
  )
  const result = summary(evaluated.data)
  assert(Math.abs(result.capitalQuote - target) <= 0.00001)
  return result
}

const matchedSingle = await atBudget(single, singleSummary.capitalQuote)
const matchedMulti = await atBudget(multi, multiSummary.capitalQuote)
const timing = []
for (let i = 0; i < 12; i++) {
  const result = await compileContour(request, example)
  assert.deepEqual(result.alternatives, rawResult.alternatives)
  timing.push(result.solveMs)
}
timing.sort((a, b) => a - b)
console.log(
  JSON.stringify(
    {
      version: 1,
      measuredAt: new Date().toISOString(),
      basis: example,
      request,
      candidateLibrary: rawResult.candidates,
      allocation: {
        hold: holdSummary,
        single: singleSummary,
        multi: multiSummary,
      },
      matchedCapital: {
        targetQuote: target,
        toleranceQuote: 0.00001,
        method:
          'Rescaled selected shapes, then re-quantized and re-evaluated under the original mandate.',
        single: matchedSingle,
        multi: matchedMulti,
      },
      runtime: {
        node: process.version,
        processor: cpus()[0]?.model,
        platform: platform(),
        architecture: arch(),
        sampleMs: timing,
        p50Ms: timing[5],
        p95Ms: timing[11],
      },
    },
    null,
    2,
  ),
)
