import { performance } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import {
  budget,
  clarification,
  deliberate,
  newRun,
} from '../packages/application/committee.ts'
import {
  compileContour,
  compilerReady,
  snapshotExpired,
} from '../packages/application/compile.ts'
import { geminiFromEnv } from '../packages/application/gemini.ts'
import {
  committeeRequest,
  marketMetric,
} from '../packages/contracts/committee.ts'
import { concavity, tokenAmount } from '../packages/contracts/compile.ts'
import type {
  CommitteeRequest,
  Decision,
} from '../packages/contracts/committee.ts'
import type { Plan, Snapshot, Study } from '../packages/contracts/compile.ts'

const example: Snapshot = {
  provenance: 'synthetic',
  observedAt: null,
  balances: 'example',
  account: null,
  gas: null,
  baseIsToken0: true,
  sqrtPriceX96: '79228162514264337593543950336',
  feePpm: 3000,
  tickSpacing: 60,
  id: 'commons-example-v2',
  market: 'example',
  reference: 'Synthetic balances',
  base: { symbol: 'BASE', decimals: 8, raw: '10000000000' },
  quote: { symbol: 'QUOTE', decimals: 6, raw: '10000000000' },
  spot: 100,
  domain: [70, 130],
  coverage: null,
  existing: [
    { lower: 70, upper: 87, liquidity: 8000 },
    { lower: 87, upper: 114, liquidity: 18000 },
    { lower: 114, upper: 130, liquidity: 12000 },
  ],
}

const args = parseArgs({
  options: {
    live: { type: 'string', multiple: true },
    case: { type: 'string', multiple: true },
  },
  strict: true,
})
const solveBudget = 1
const gap = {
  kind: 'trade',
  direction: 'both',
  baseInput: '20',
  quoteInput: '2000',
  maxMove: 2,
} as const
const plain: Study = {
  ceiling: 2,
  reserve: '4500',
  depth: { kind: 'none' },
  checkpoints: [],
}
const payoff: Study['checkpoints'] = [
  { id: 'left', price: 75, target: '16800', pinned: false, tolerance: '0' },
  { id: 'right', price: 125, target: '20400', pinned: false, tolerance: '0' },
]
const tables: {
  name: string
  expected: Decision['kind'] | 'STALE'
  basis?: Snapshot
  change: Partial<Study>
  priority?: CommitteeRequest['preferences']['priority']
  latitude?: string
}[] = [
  {
    name: 'healthy',
    expected: 'HOLD',
    change: { depth: { ...gap, baseInput: '2', quoteInput: '200' } },
  },
  {
    name: 'thin',
    expected: 'SELECT',
    change: { depth: gap, checkpoints: payoff },
    basis: {
      ...example,
      id: 'frozen-thin',
      existing:
        example.existing?.map((range) => ({
          ...range,
          liquidity: range.liquidity * 0.8,
        })) ?? null,
    },
    priority: 'depth',
  },
  {
    name: 'reserve',
    expected: 'SELECT',
    change: { reserve: '8100', checkpoints: payoff },
    priority: 'reserve',
    latitude: '150',
  },
  {
    name: 'depth',
    expected: 'SELECT',
    change: { depth: gap, checkpoints: payoff },
    priority: 'depth',
    latitude: '150',
  },
  {
    name: 'competing',
    expected: 'SELECT',
    change: { depth: gap, checkpoints: payoff },
    latitude: '900',
  },
  {
    name: 'impossible',
    expected: 'INFEASIBLE',
    basis: concavity,
    change: {
      checkpoints: [
        {
          id: 'left',
          price: 1750,
          target: '24000',
          pinned: true,
          tolerance: '0',
        },
        {
          id: 'right',
          price: 2500,
          target: '30000',
          pinned: true,
          tolerance: '0',
        },
        {
          id: 'attempt',
          price: 3500,
          target: '39000',
          pinned: true,
          tolerance: '0',
        },
      ],
    },
  },
  { name: 'assets', expected: 'INFEASIBLE', change: { reserve: '10100' } },
  { name: 'ambiguity', expected: 'CLARIFY', change: {}, priority: null },
  {
    name: 'stale',
    expected: 'STALE',
    change: {},
    basis: {
      ...example,
      id: 'frozen-stale',
      observedAt: '2026-01-01T00:00:00.000Z',
    },
  },
  {
    name: 'resolution',
    expected: 'SELECT',
    change: { ceiling: 3, depth: gap, checkpoints: payoff },
    latitude: '850',
  },
]
const names = new Set(tables.map(({ name }) => name))
const invalid = [...(args.values.case ?? []), ...(args.values.live ?? [])].find(
  (name) => !names.has(name),
)
if (invalid) throw Error('Unknown benchmark case: ' + invalid)
if ((args.values.live?.length ?? 0) > 3)
  throw Error('Run at most three live cases per invocation.')
if (!(await compilerReady()))
  throw Error(
    'Start the Contour compiler and set CONTOUR_COMPILER_PORT if needed.',
  )
const live = args.values.live?.length ? geminiFromEnv() : undefined
if (args.values.live?.length && !live)
  throw Error('Set GEMINI_API_KEY and GEMINI_MODEL for a free-tier project.')

function metrics(
  plan: Plan | undefined,
  basis: Snapshot,
  request: CommitteeRequest,
) {
  if (!plan) return null
  const pinViolation = request.design.checkpoints.some(
    ({ id, pinned, tolerance }) =>
      pinned &&
      Math.abs(
        plan.checkpoints.find((point) => point.id === id)?.difference ??
          Infinity,
      ) >
        Number(tolerance) + 1e-8,
  )
  const depth = request.design.depth
  const shortfall =
    depth.kind === 'trade'
      ? Math.max(0, ...plan.trades.map(({ move }) => move - depth.maxMove))
      : depth.kind === 'band'
        ? Math.max(0, depth.minimum - (plan.bandMinimum ?? 0))
        : null
  return {
    planId: plan.planId,
    payoffError: plan.maxError,
    quoteReserve: plan.freeQuote,
    marketMetric: marketMetric(plan, basis.spot),
    depthShortfall: shortfall,
    capitalQuoteEquivalent:
      (tokenAmount(basis.base) - plan.freeBase) * basis.spot +
      tokenAmount(basis.quote) -
      plan.freeQuote,
    prospectiveOperations: plan.positions.length,
    hardConstraintViolation:
      pinViolation ||
      plan.freeQuote + 1e-8 < Number(request.design.reserve) ||
      plan.positions.length > request.design.ceiling ||
      (shortfall ?? 0) > 1e-8,
  }
}

async function baseline(
  request: CommitteeRequest,
  basis: Snapshot,
  fixedRange: boolean,
) {
  if (snapshotExpired(basis)) return { outcome: 'STALE', solves: 0 }
  const missing = clarification(request)
  if (missing)
    return { outcome: missing.kind, reason: missing.explanation, solves: 0 }
  const result = await compileContour(request.design, basis, { fixedRange })
  const zero = result.alternatives[0]
  const hold =
    zero.status === 'compiled' &&
    zero.maxError <= Number(request.preferences.payoffLatitude) + 1e-10
  const choice = hold
    ? zero
    : result.alternatives[
        fixedRange
          ? Math.min(1, request.design.ceiling)
          : request.design.ceiling
      ]
  if (choice.status !== 'compiled')
    return {
      outcome: choice.status === 'infeasible' ? 'INFEASIBLE' : 'INTERRUPTED',
      reason: choice.reason,
      solves: 1,
    }
  return {
    outcome: hold ? 'HOLD' : choice.positions.length ? 'SELECT' : 'CLARIFY',
    ...metrics(choice, basis, request),
    solves: 1,
  }
}

const rows = []
for (const item of tables) {
  if (
    args.values.case &&
    !args.values.case.includes(item.name) &&
    !args.values.live?.includes(item.name)
  )
    continue
  const basis = item.basis ?? example
  const request = committeeRequest.parse({
    schemaVersion: 1,
    design: {
      ...plain,
      ...item.change,
      schemaVersion: 2,
      revision: 0,
      snapshotId: basis.id,
    },
    preferences: {
      priority: item.priority === undefined ? 'payoff' : item.priority,
      payoffLatitude: item.latitude ?? '0',
      unresolved: [],
    },
  })
  for (const method of ['fixed range', 'default compiler'] as const) {
    const start = performance.now()
    const result = await baseline(request, basis, method === 'fixed range')
    rows.push({
      case: item.name,
      method,
      expected: item.expected,
      ...result,
      correctDecision: result.outcome === item.expected,
      elapsedMs: Math.round(performance.now() - start),
      requests: 0,
      input: 0,
      output: 0,
    })
  }
  const repeats =
    args.values.live?.filter((name) => name === item.name).length ?? 0
  for (const method of ['single', 'committee'] as const) {
    if (!repeats || !live) {
      rows.push({
        case: item.name,
        method,
        expected: item.expected,
        outcome: 'UNMEASURED',
      })
      continue
    }
    for (let repeat = 0; repeat < repeats; repeat++) {
      const start = performance.now()
      const run = await deliberate(
        newRun(request, basis, live),
        basis,
        live,
        method,
      )
      const result = run.decision
      const plan =
        result && 'planId' in result
          ? run.plans.find(({ planId }) => planId === result.planId)
          : undefined
      const outcome =
        result?.kind ??
        (run.message?.startsWith('Pool snapshot expired')
          ? 'STALE'
          : 'INTERRUPTED')
      rows.push({
        case: item.name,
        method,
        repeat: repeat + 1,
        expected: item.expected,
        outcome,
        correctDecision: outcome === item.expected,
        ...metrics(plan, basis, request),
        reason: result?.explanation ?? run.message,
        ...run.usage,
        elapsedMs: Math.round(performance.now() - start),
        proposals: run.proposals,
        challenges: run.challenges,
        events: run.events,
      })
    }
  }
}
console.log(
  JSON.stringify(
    {
      schemaVersion: 1,
      measuredAt: new Date().toISOString(),
      model: live?.name ?? null,
      budgets: {
        fixedRange: solveBudget,
        defaultCompiler: solveBudget,
        single: { modelRequests: 4, solves: 3 },
        committee: budget,
        maxOutputTokens: 2048,
      },
      conditions:
        'Synthetic frozen studies. Fixed range uses one domain-wide position; all methods use the same balances, checkpoints, reserve, movement and fees. Capital and operation counts are modeled; no transactions submitted. Trade shortfall is worst excess movement in percentage points, band shortfall is liquidity units. Report incorrect selections and omitted live runs.',
      rows,
    },
    null,
    2,
  ),
)
