import { createRequire } from 'node:module'
import type { Position, Snapshot, Study } from '../contracts/compile.ts'

const {
  TickMath,
  SqrtPriceMath,
  maxLiquidityForAmounts,
}: typeof import('@uniswap/v3-sdk') = createRequire(import.meta.url)(
  '@uniswap/v3-sdk',
)
const JSBI: typeof import('jsbi').default = createRequire(import.meta.url)(
  'jsbi',
)

type Candidate = Pick<Position, 'ticks' | 'lower' | 'upper'>
type Orientation = Pick<Snapshot, 'base' | 'quote' | 'baseIsToken0'>
const q96 = 2 ** 96

export function humanPrice(raw: bigint | string, basis: Orientation) {
  const ratio = Number(raw) / q96
  return (
    (basis.baseIsToken0 ? ratio ** 2 : ratio ** -2) *
    10 ** (basis.base.decimals - basis.quote.decimals)
  )
}

export function sqrtAtTick(tick: number) {
  return TickMath.getSqrtRatioAtTick(tick).toString()
}

export function tickPrice(tick: number, basis: Orientation) {
  return humanPrice(sqrtAtTick(tick), basis)
}

export function liquidityScale(basis: Orientation) {
  return 10 ** ((basis.base.decimals + basis.quote.decimals) / 2)
}

export function startingAmounts(
  ticks: Candidate['ticks'],
  raw: bigint,
  basis: Pick<Snapshot, 'sqrtPriceX96' | 'baseIsToken0'>,
  roundUp = true,
) {
  const lower = TickMath.getSqrtRatioAtTick(ticks[0])
  const upper = TickMath.getSqrtRatioAtTick(ticks[1])
  const spot = BigInt(basis.sqrtPriceX96)
  const clamped =
    spot < BigInt(lower.toString())
      ? lower
      : spot > BigInt(upper.toString())
        ? upper
        : JSBI.BigInt(spot.toString())
  const liquidity = JSBI.BigInt(raw.toString())
  const first = BigInt(
    SqrtPriceMath.getAmount0Delta(
      clamped,
      upper,
      liquidity,
      roundUp,
    ).toString(),
  )
  const second = BigInt(
    SqrtPriceMath.getAmount1Delta(
      lower,
      clamped,
      liquidity,
      roundUp,
    ).toString(),
  )
  return basis.baseIsToken0
    ? ([first, second] as const)
    : ([second, first] as const)
}

// Reserve requirements round up. Spending limits always come from exact raw balances.
export function reserveRaw(amount: string, decimals: number) {
  const [whole, fraction = ''] = amount.split('.')
  const units = fraction.slice(0, decimals).padEnd(decimals, '0')
  return (
    BigInt(whole + units) + (/[1-9]/.test(fraction.slice(decimals)) ? 1n : 0n)
  )
}

export function tradeBounds(study: Study, spot: number) {
  if (study.depth.kind !== 'trade') return []
  const change = study.depth.maxMove / 100
  return [
    ...(study.depth.direction !== 'quote' ? [spot * (1 - change)] : []),
    ...(study.depth.direction !== 'base' ? [spot * (1 + change)] : []),
  ]
}

export function candidatesFor(basis: Snapshot, study: Study): Candidate[] {
  const [minPrice, maxPrice] = basis.domain
  const { spot, tickSpacing: spacing } = basis
  const targets = study.checkpoints.map(({ price }) => price)
  const depth =
    study.depth.kind === 'band'
      ? [study.depth.lower, study.depth.upper]
      : tradeBounds(study, spot)
  const points = [...new Set([minPrice, maxPrice, spot, ...targets, ...depth])]
    .filter((price) => minPrice <= price && price <= maxPrice)
    .sort((a, b) => a - b)
  const index = points.indexOf(spot)
  const ordered = [
    [minPrice, maxPrice],
    [points[index - 1], points[index + 1]],
    ...(depth.length
      ? [[Math.min(spot, ...depth), Math.max(spot, ...depth)], depth]
      : []),
    [minPrice, spot],
    [spot, maxPrice],
    ...points.slice(1).map((price, i) => [points[i], price]),
    ...points.slice(2).map((price, i) => [points[i], price]),
  ]
  const ranges = new Map<string, Candidate>()
  const lowTick = Math.ceil(TickMath.MIN_TICK / spacing) * spacing
  const highTick = Math.floor(TickMath.MAX_TICK / spacing) * spacing
  const orientation = basis.baseIsToken0 ? 1 : -1
  function aligned(price: number, round: 'floor' | 'ceil') {
    const normalized =
      price / 10 ** (basis.base.decimals - basis.quote.decimals)
    const compressed =
      (orientation * Math.log(normalized)) / (Math.log1p(0.0001) * spacing)
    let result = Math.min(
      highTick,
      Math.max(lowTick, Math[round](compressed) * spacing),
    )
    // Correct near exact ticks using protocol prices rather than the logarithm.
    const relation = (tick: number) =>
      orientation * (tickPrice(tick, basis) - price)
    if (round === 'floor') {
      if (result > lowTick && relation(result) > 0) result -= spacing
      if (result < highTick && relation(result + spacing) <= 0)
        result += spacing
    } else {
      if (result < highTick && relation(result) < 0) result += spacing
      if (result > lowTick && relation(result - spacing) >= 0) result -= spacing
    }
    return result
  }
  for (const [a, b] of ordered) {
    if (a === undefined || b === undefined || a >= b) continue
    const lower = aligned(basis.baseIsToken0 ? a : b, 'floor')
    const upper = aligned(basis.baseIsToken0 ? b : a, 'ceil')
    if (lower >= upper) continue
    const bounds = [tickPrice(lower, basis), tickPrice(upper, basis)]
    ranges.set(lower + ':' + upper, {
      ticks: [lower, upper],
      lower: Math.min(...bounds),
      upper: Math.max(...bounds),
    })
    if (ranges.size === 8) break
  }
  return [...ranges.values()].sort(
    (a, b) => a.ticks[0] - b.ticks[0] || a.ticks[1] - b.ticks[1],
  )
}

export function liquidityIntervals(
  coverage: NonNullable<Snapshot['coverage']>,
  basis: Orientation,
) {
  const { lowerTick, upperTick, currentTick, active, initialized } = coverage
  if (!(lowerTick <= currentTick && currentTick < upperTick))
    throw Error('Invalid tick coverage.')
  let liquidity = BigInt(active)
  for (const { tick, net } of initialized) {
    if (lowerTick < tick && tick <= currentTick) liquidity -= BigInt(net)
  }
  let lower = lowerTick
  return [
    ...initialized.filter(({ tick }) => lowerTick < tick && tick < upperTick),
    { tick: upperTick, net: '0' },
  ]
    .map(({ tick, net }) => {
      if (liquidity < 0n || liquidity >= 1n << 128n || tick <= lower)
        throw Error('Inconsistent tick coverage.')
      const prices = [tickPrice(lower, basis), tickPrice(tick, basis)]
      const result = {
        lower: Math.min(...prices),
        upper: Math.max(...prices),
        liquidity: Number(liquidity) / liquidityScale(basis),
      }
      liquidity += BigInt(net)
      lower = tick
      return result
    })
    .sort((a, b) => a.lower - b.lower)
}

// The V2 position manager uses the SDK's truncated intermediate product.
export function liquidityForAmounts(
  ticks: Candidate['ticks'],
  sqrtPrice: string,
  amounts: readonly [bigint, bigint],
) {
  return BigInt(
    maxLiquidityForAmounts(
      JSBI.BigInt(sqrtPrice),
      TickMath.getSqrtRatioAtTick(ticks[0]),
      TickMath.getSqrtRatioAtTick(ticks[1]),
      amounts[0].toString(),
      amounts[1].toString(),
      false,
    ).toString(),
  )
}
