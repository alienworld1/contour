import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import {
  alternative,
  ceilings,
  failure,
  tickRange,
  plan as compiledPlan,
  snapshotMaxAgeMs,
} from '../contracts/compile.ts'
import type {
  CompileRequest,
  CompileResult,
  Failure,
  Position,
  Plan,
  Study,
  Snapshot,
} from '../contracts/compile.ts'
import { checkpointWall } from '../contracts/geometry.ts'
import {
  candidatesFor,
  liquidityScale,
  reserveRaw,
  startingAmounts,
} from '../protocol/math.ts'

const compilerUrl =
  'http://127.0.0.1:' + (process.env.CONTOUR_COMPILER_PORT ?? '8765')
const solveTimeoutMs =
  Number(process.env.CONTOUR_SOLVE_SECONDS ?? '2.5') * 1000 + 2000
const searchResult = z.object({
  supports: z
    .array(
      z.object({
        indices: z.array(z.int().min(0).max(7)).max(3),
        liquidities: z.array(z.number().nonnegative()).max(3),
        error: z.number().nonnegative(),
      }),
    )
    .max(93),
  continuous: z.array(z.number().nonnegative().nullable()).length(4),
  failures: z.array(failure.nullable()).length(4),
})
const alternatives = z.tuple([
  alternative,
  alternative,
  alternative,
  alternative,
])

export type CompileOptions = {
  fixedRange?: boolean
  preference?: { objective: 'reserve' | 'depth'; maxError: number }
}

export function snapshotExpired(basis: Snapshot, now = Date.now()) {
  return (
    basis.observedAt !== null &&
    now - Date.parse(basis.observedAt) >= snapshotMaxAgeMs
  )
}

export async function compilerReady(): Promise<boolean> {
  try {
    return (
      await fetch(compilerUrl + '/healthz', {
        signal: AbortSignal.timeout(1000),
      })
    ).ok
  } catch {
    return false
  }
}

async function callCompiler(path: string, payload: object) {
  const response = await fetch(compilerUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(path === '/solve' ? solveTimeoutMs : 4500),
  })
  if (!response.ok) throw Error('Compiler request failed.')
  return response.json() as Promise<unknown>
}

export function quantize(
  basis: Snapshot,
  reserve: string,
  ranges: {
    candidate: Pick<Position, 'ticks' | 'lower' | 'upper'>
    liquidity: number
  }[],
) {
  const base = BigInt(basis.base.raw)
  const quote = BigInt(basis.quote.raw)
  const availableQuote = quote - reserveRaw(reserve, basis.quote.decimals)
  if (availableQuote < 0n) return undefined
  const scale = liquidityScale(basis)
  const maxLiquidity = (1n << 127n) - 1n
  const unscaled = ranges.map(({ candidate, liquidity }) => {
    const units = BigInt(Math.floor(liquidity * scale))
    return { candidate, units: units > maxLiquidity ? maxLiquidity : units }
  })
  const precision = 1n << 128n
  function commitments(factor: bigint) {
    let baseSum = 0n
    let quoteSum = 0n
    const positions: Position[] = []
    for (const { candidate, units } of unscaled) {
      const raw = (units * factor) / precision
      if (raw === 0n) continue
      const [x, y] = startingAmounts(candidate.ticks, raw, basis)
      if (x >= 1n << 128n || y >= 1n << 128n) return
      baseSum += x
      quoteSum += y
      if (baseSum > base || quoteSum > availableQuote) return
      positions.push({
        ...candidate,
        liquidity: Number(raw) / scale,
        liquidityRaw: raw.toString(),
        baseRaw: x.toString(),
        quoteRaw: y.toString(),
      })
    }
    return {
      positions,
      freeBaseRaw: (base - baseSum).toString(),
      freeQuoteRaw: (quote - quoteSum).toString(),
    }
  }
  const full = commitments(precision)
  if (full) return full
  // Upward payment rounding can exceed a binding cap by raw units.
  // Find the greatest common downward scaling that still fits exact balances.
  let lo = 0n
  let hi = precision
  while (hi - lo > 1n) {
    const mid = (hi + lo) / 2n
    if (commitments(mid)) lo = mid
    else hi = mid
  }
  return commitments(lo)
}

export async function compileContour(
  request: CompileRequest,
  basis: Snapshot,
  options: CompileOptions = {},
): Promise<CompileResult> {
  const started = performance.now()
  const { pointsOutside, anchorPoint } = {
    pointsOutside: request.checkpoints.some(
      ({ price }) => price < basis.domain[0] || price > basis.domain[1],
    ),
    anchorPoint: request.checkpoints.some(({ price }) => price === basis.spot),
  }
  let candidates: CompileResult['candidates'] = []
  function response(plans: CompileResult['alternatives']): CompileResult {
    return {
      schemaVersion: 2,
      purpose: 'evaluation-only',
      revision: request.revision,
      snapshotId: request.snapshotId,
      solveMs: Math.round(performance.now() - started),
      candidates,
      alternatives: plans,
    }
  }
  function refuse(problem: Failure) {
    return response([problem, problem, problem, problem])
  }
  if (basis.id !== request.snapshotId || snapshotExpired(basis)) {
    return refuse({
      status: 'unavailable',
      category: 'stale',
      reason: 'Pool snapshot expired. Refresh pool data to recompile.',
    })
  }
  if (pointsOutside || anchorPoint) {
    return refuse({
      status: 'infeasible',
      category: 'geometry',
      reason:
        'Move checkpoints inside the study domain and away from the fixed starting price.',
    })
  }
  for (const point of request.checkpoints) {
    if (!point.pinned) continue
    const wall = checkpointWall(basis, request.checkpoints, point)
    if (
      wall &&
      Math.abs(wall.attempted - wall.limit) > Number(point.tolerance) + 1e-8
    ) {
      return refuse({
        status: 'infeasible',
        category: 'geometry',
        reason: `${wall.rule} sets a ${wall.side} of ${wall.limit.toLocaleString('en', { maximumFractionDigits: 8 })} ${basis.quote.symbol} at price ${wall.price}. Edit the pin or its tolerance.`,
      })
    }
  }
  try {
    candidates = candidatesFor(basis, request)
    if (options.fixedRange) {
      candidates = candidates.filter(
        ({ lower, upper }) =>
          lower <= basis.domain[0] && upper >= basis.domain[1],
      )
    }
    const payload = {
      ...evaluationInput(basis, request),
      candidates,
      ...(options.preference ? { preference: options.preference } : {}),
    }
    const search = searchResult.parse(await callCompiler('/solve', payload))
    if (search.supports.length === 0) {
      return response(alternatives.parse(search.failures))
    }
    const rounded = search.supports.flatMap((support) => {
      if (support.indices.length !== support.liquidities.length)
        throw Error('Invalid support.')
      const ranges = support.indices.map((index, i) => {
        const candidate = candidates[index]
        if (!candidate) throw Error('Invalid candidate.')
        tickRange.parse(candidate.ticks)
        return { candidate, liquidity: support.liquidities[i] }
      })
      const allocation = quantize(basis, request.reserve, ranges)
      if (!allocation) return []
      const planId = createHash('sha256')
        .update(
          JSON.stringify({
            basis: basis.id,
            reserve: request.reserve,
            checkpoints: request.checkpoints,
            depth: request.depth,
            allocation,
          }),
        )
        .digest('hex')
        .slice(0, 24)
      return [{ ...allocation, planId, continuousError: support.error }]
    })
    const plans = alternatives.parse(
      await callCompiler('/evaluate', {
        ...payload,
        continuous: search.continuous,
        failures: search.failures,
        rounded,
      }),
    )
    if (
      plans.some(
        (plan, i) =>
          plan.status === 'compiled' && plan.positions.length > ceilings[i],
      )
    ) {
      throw Error('The plan exceeds the position ceiling.')
    }
    if (snapshotExpired(basis)) {
      return refuse({
        status: 'unavailable',
        category: 'stale',
        reason: 'Pool snapshot expired. Refresh pool data to recompile.',
      })
    }
    return response(plans)
  } catch (error) {
    const timedOut =
      error instanceof DOMException && error.name === 'TimeoutError'
    return refuse({
      status: 'unavailable',
      category: timedOut ? 'timeout' : 'solver',
      reason: timedOut
        ? 'Compiler timed out. Try compiling again.'
        : 'Compiler unavailable. Try compiling again.',
    })
  }
}

function evaluationInput(basis: Snapshot, study: Study) {
  return {
    study: {
      reserve: study.reserve,
      checkpoints: study.checkpoints,
      depth: study.depth,
    },
    basis: {
      spot: basis.spot,
      base: { raw: basis.base.raw, decimals: basis.base.decimals },
      quote: { raw: basis.quote.raw, decimals: basis.quote.decimals },
      domain: basis.domain,
      feePpm: basis.feePpm,
      existing: basis.existing,
    },
  }
}

export async function evaluateFixedPlan(
  basis: Snapshot,
  study: Study,
  allocation: Pick<
    Plan,
    'positions' | 'freeBaseRaw' | 'freeQuoteRaw' | 'planId' | 'continuousError'
  >,
) {
  const plans = alternatives.parse(
    await callCompiler('/evaluate', {
      ...evaluationInput(basis, study),
      candidates: allocation.positions.map(({ ticks, lower, upper }) => ({
        ticks,
        lower,
        upper,
      })),
      continuous: ceilings.map(() => allocation.continuousError),
      failures: [null, null, null, null],
      rounded: [allocation],
    }),
  )
  return compiledPlan.safeParse(plans[study.ceiling])
}
