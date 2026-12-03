import { holdValue } from './compile.ts'
import type { Plan, Snapshot, Study } from './compile.ts'

export type Wall = {
  id: string
  attempted: number
  price: number
  limit: number
  side: 'minimum' | 'maximum'
  rule: string
  guides: { price: number; value: number }[]
}

export function checkpointWall(
  basis: Snapshot,
  points: Study['checkpoints'],
  point: Study['checkpoints'][number],
): Wall | undefined {
  const p = point.price
  const attempted = Number(point.target)
  const held = holdValue(basis, p)
  const anchor = holdValue(basis, basis.spot)
  const pins = [
    ...points
      .filter((pin) => pin.id !== point.id && pin.pinned)
      .map((pin) => ({
        price: pin.price,
        value: Number(pin.target),
        low: Number(pin.target) - Number(pin.tolerance),
        high: Number(pin.target) + Number(pin.tolerance),
      })),
    { price: basis.spot, value: anchor, low: anchor, high: anchor },
  ].sort((a, b) => a.price - b.price)
  let lower = {
    limit: 0,
    rule: 'Nonnegative principal',
    guides: [] as Wall['guides'],
  }
  let upper = { limit: held, rule: 'Hold line', guides: [] as Wall['guides'] }
  for (const [i, a] of pins.entries()) {
    if (a.price === p) {
      lower = { limit: a.low, rule: 'Starting value', guides: [a] }
      upper = { limit: a.high, rule: 'Starting value', guides: [a] }
    }
    if (a.price < p && a.low > lower.limit)
      lower = { limit: a.low, rule: 'Monotonicity', guides: [a] }
    if (a.price > p && a.high < upper.limit)
      upper = { limit: a.high, rule: 'Monotonicity', guides: [a] }
    for (const b of pins.slice(i + 1)) {
      if (a.price === b.price) continue
      const fraction = (p - a.price) / (b.price - a.price)
      if (fraction > 0 && fraction < 1) {
        const limit = a.low * (1 - fraction) + b.low * fraction
        if (limit > lower.limit)
          lower = { limit, rule: 'Concavity', guides: [a, b] }
      } else if (fraction < 0 || fraction > 1) {
        const limit =
          fraction < 0
            ? a.high * (1 - fraction) + b.low * fraction
            : a.low * (1 - fraction) + b.high * fraction
        // On ties, show the two pinned points that establish the secant.
        const usesAnchor = a.price === basis.spot || b.price === basis.spot
        const strongerTie =
          upper.guides.length === 0 ||
          (!usesAnchor &&
            upper.guides.some((guide) => guide.price === basis.spot))
        if (
          limit < upper.limit - 1e-8 ||
          (Math.abs(limit - upper.limit) <= 1e-8 && strongerTie)
        )
          upper = { limit, rule: 'Concavity', guides: [a, b] }
      }
    }
  }
  const epsilon = Math.max(1e-9, held * 1e-12)
  if (attempted < lower.limit - epsilon)
    return { id: point.id, attempted, price: p, side: 'minimum', ...lower }
  if (attempted > upper.limit + epsilon)
    return { id: point.id, attempted, price: p, side: 'maximum', ...upper }
}

export function inventoryAt(plan: Plan, price: number) {
  const slice =
    plan.proposed.find(
      (segment) => segment.lower <= price && price < segment.upper,
    ) ?? plan.proposed.at(-1)
  if (!slice) throw Error('Missing compiled inventory interval.')
  const root = Math.sqrt(price)
  const insideBase = Math.max(0, slice.baseOffset + slice.liquidity / root)
  const insideQuote = Math.max(0, slice.quoteOffset + slice.liquidity * root)
  return {
    insideBase,
    insideQuote,
    active: slice.active,
    value: (plan.freeBase + insideBase) * price + plan.freeQuote + insideQuote,
  }
}
