export const BASE_HOLDING = 10
export const QUOTE_HOLDING = 1000
export const SPOT = 100
export const DOMAIN: readonly [number, number] = [60, 160]

export type LiquidityRange = {
  lower: number
  upper: number
  liquidity: number
}

export const EXISTING_LIQUIDITY: readonly LiquidityRange[] = [
  { lower: 60, upper: 82, liquidity: 160 },
  { lower: 82, upper: 118, liquidity: 220 },
  { lower: 118, upper: 160, liquidity: 160 },
]

export type LandingPresetId = 'commons' | 'staircase' | 'anchor'

export type LandingPreset = {
  id: LandingPresetId
  name: string
  summary: string
  reserveTarget: number
  positions: readonly LiquidityRange[]
}

export const LANDING_PRESETS: readonly LandingPreset[] = [
  {
    id: 'commons',
    name: 'The Commons',
    summary: 'Balanced pool depth around spot with a clear cash reserve.',
    reserveTarget: 400,
    positions: [
      { lower: 82, upper: 118, liquidity: 320 },
      { lower: 68, upper: 136, liquidity: 120 },
    ],
  },
  {
    id: 'staircase',
    name: 'The Staircase',
    summary:
      'Gradual conversion from volatile inventory into quote as price rises.',
    reserveTarget: 200,
    positions: [
      { lower: 88, upper: 108, liquidity: 260 },
      { lower: 100, upper: 122, liquidity: 310 },
      { lower: 116, upper: 146, liquidity: 320 },
    ],
  },
  {
    id: 'anchor',
    name: 'The Anchor',
    summary:
      'Strict uncommitted cash reserve first, deploying only a measured slice.',
    reserveTarget: 700,
    positions: [{ lower: 86, upper: 116, liquidity: 240 }],
  },
]

export function getPreset(id: LandingPresetId): LandingPreset {
  const preset = LANDING_PRESETS.find((entry) => entry.id === id)
  if (!preset) {
    throw new Error(`Unknown landing preset: ${id}`)
  }
  return preset
}

export function positionAmountsAt(
  pos: LiquidityRange,
  price: number,
): { base: number; quote: number } {
  const clamped = Math.min(pos.upper, Math.max(pos.lower, price))
  const p = Math.sqrt(clamped)
  const base = pos.liquidity * (1 / p - 1 / Math.sqrt(pos.upper))
  const quote = pos.liquidity * (p - Math.sqrt(pos.lower))
  return {
    base: Math.max(0, base),
    quote: Math.max(0, quote),
  }
}

export type EvaluatedLandingState = {
  preset: LandingPreset
  price: number
  freeBase: number
  freeQuote: number
  lpBase: number
  lpQuote: number
  activeRanges: number
  compiledValue: number
  holdValue: number
}

export function evaluateLandingPreset(
  presetId: LandingPresetId,
  price: number,
): EvaluatedLandingState {
  const preset = getPreset(presetId)
  let spotLpBase = 0
  let spotLpQuote = 0
  for (const pos of preset.positions) {
    const atSpot = positionAmountsAt(pos, SPOT)
    spotLpBase += atSpot.base
    spotLpQuote += atSpot.quote
  }

  const freeBase = BASE_HOLDING - spotLpBase
  const freeQuote = QUOTE_HOLDING - spotLpQuote

  if (freeBase < -1e-9 || freeQuote < -1e-9) {
    throw new Error(
      `Preset ${presetId} exceeds initial holdings at spot ${SPOT}.`,
    )
  }

  const clampedFreeBase = Math.max(0, freeBase)
  const clampedFreeQuote = Math.max(0, freeQuote)

  let lpBase = 0
  let lpQuote = 0
  let activeRanges = 0
  for (const pos of preset.positions) {
    const atPrice = positionAmountsAt(pos, price)
    lpBase += atPrice.base
    lpQuote += atPrice.quote
    if (pos.lower <= price && price <= pos.upper) {
      activeRanges += 1
    }
  }

  const compiledValue =
    (clampedFreeBase + lpBase) * price + clampedFreeQuote + lpQuote
  const holdValue = BASE_HOLDING * price + QUOTE_HOLDING

  return {
    preset,
    price,
    freeBase: clampedFreeBase,
    freeQuote: clampedFreeQuote,
    lpBase,
    lpQuote,
    activeRanges,
    compiledValue,
    holdValue,
  }
}

export type CurvePoint = {
  price: number
  hold: number
  compiled: number
}

export function samplePayoffCurve(
  presetId: LandingPresetId,
  steps = 80,
): CurvePoint[] {
  const preset = getPreset(presetId)
  const [lo, hi] = DOMAIN
  const prices = new Set<number>([lo, hi, SPOT])

  for (let i = 0; i <= steps; i++) {
    const p = lo + ((hi - lo) * i) / steps
    prices.add(Number(p.toFixed(6)))
  }

  for (const pos of preset.positions) {
    if (pos.lower >= lo && pos.lower <= hi) prices.add(pos.lower)
    if (pos.upper >= lo && pos.upper <= hi) prices.add(pos.upper)
  }

  return [...prices]
    .sort((a, b) => a - b)
    .map((price) => {
      const evaluated = evaluateLandingPreset(presetId, price)
      return {
        price,
        hold: evaluated.holdValue,
        compiled: evaluated.compiledValue,
      }
    })
}

export type CrossSectionBin = {
  lower: number
  upper: number
  existing: number
  proposed: number
}

export function liquidityCrossSection(
  presetId: LandingPresetId,
): CrossSectionBin[] {
  const preset = getPreset(presetId)
  const [lo, hi] = DOMAIN
  const breakpoints = new Set<number>([lo, hi])

  for (const bin of EXISTING_LIQUIDITY) {
    if (bin.lower >= lo && bin.lower <= hi) breakpoints.add(bin.lower)
    if (bin.upper >= lo && bin.upper <= hi) breakpoints.add(bin.upper)
  }

  for (const pos of preset.positions) {
    if (pos.lower >= lo && pos.lower <= hi) breakpoints.add(pos.lower)
    if (pos.upper >= lo && pos.upper <= hi) breakpoints.add(pos.upper)
  }

  const sorted = [...breakpoints].sort((a, b) => a - b)
  const bins: CrossSectionBin[] = []

  for (let i = 0; i < sorted.length - 1; i++) {
    const lower = sorted[i]
    const upper = sorted[i + 1]
    if (upper <= lower) continue
    const mid = (lower + upper) / 2

    let existing = 0
    for (const bin of EXISTING_LIQUIDITY) {
      if (bin.lower <= mid && mid < bin.upper) {
        existing += bin.liquidity
      }
    }

    let proposed = 0
    for (const pos of preset.positions) {
      if (pos.lower <= mid && mid < pos.upper) {
        proposed += pos.liquidity
      }
    }

    bins.push({ lower, upper, existing, proposed })
  }

  return bins
}
