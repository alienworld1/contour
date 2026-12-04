import { z } from 'zod'
import { validStudy } from './compile.ts'
import type { Snapshot, Study } from './compile.ts'
import { mandateFields, mandatePreferences } from './committee.ts'
import type { Preferences } from './committee.ts'

export const blueprintName = z.enum([
  'The Commons',
  'The Staircase',
  'The Anchor',
  'Manual study',
])
const units = z.enum(['absolute', 'relative'])
export const blueprintUnits = z.strictObject({
  checkpoints: units,
  reserve: units,
  trade: units,
})
export type BlueprintUnits = z.infer<typeof blueprintUnits>

export const absoluteUnits: BlueprintUnits = {
  checkpoints: 'absolute',
  reserve: 'absolute',
  trade: 'absolute',
}
export const relativeUnits: BlueprintUnits = {
  checkpoints: 'relative',
  reserve: 'relative',
  trade: 'relative',
}
export const emptyPreferences: Preferences = {
  priority: null,
  payoffLatitude: '0',
  unresolved: [],
}

export const blueprint = z.strictObject({
  version: z.literal(1),
  name: blueprintName,
  units: blueprintUnits,
  tokenUnits: z
    .strictObject({
      base: z.enum([
        'TOKEN',
        'BASE',
        'QUOTE',
        'WETH',
        'USDC',
        'WHBAR',
        'SAUCE',
      ]),
      quote: z.enum([
        'TOKEN',
        'BASE',
        'QUOTE',
        'WETH',
        'USDC',
        'WHBAR',
        'SAUCE',
      ]),
    })
    .optional(),
  study: validStudy,
  preferences: mandatePreferences.extend({
    unresolved: z.array(mandateFields).max(6),
  }),
  selected: validStudy.shape.checkpoints.element.shape.id.optional(),
})
export type Blueprint = z.infer<typeof blueprint>

export const maxBlueprintBytes = 16 * 1024
export const maxShareCharacters = 8 * 1024

export function parseBlueprint(text: string): Blueprint {
  if (new TextEncoder().encode(text).byteLength > maxBlueprintBytes)
    throw Error('Blueprint exceeds the 16 KiB file limit.')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw Error('Blueprint must contain valid JSON.')
  }
  if (
    typeof value === 'object' &&
    value &&
    'version' in value &&
    value.version !== 1
  )
    throw Error('This blueprint version is unsupported.')
  const checked = blueprint.safeParse(value)
  if (!checked.success) throw Error('Blueprint contains invalid study fields.')
  return checked.data
}

// The observed interval has a different width on each side of spot. Map
// its endpoints to 0.5 and 1.5 so in-domain intent survives a narrower pool.
function mapStudy(
  study: Study,
  preferences: Pick<Preferences, 'payoffLatitude'>,
  basis: Snapshot,
  units: BlueprintUnits,
  encode: boolean,
) {
  function price(value: number) {
    if (units.checkpoints === 'absolute') return value
    if (encode) {
      const span =
        value < basis.spot
          ? basis.spot - basis.domain[0]
          : basis.domain[1] - basis.spot
      return 1 + (value - basis.spot) / (2 * span)
    }
    if (value === 0.5) return basis.domain[0]
    if (value === 1.5) return basis.domain[1]
    const span =
      value < 1 ? basis.spot - basis.domain[0] : basis.domain[1] - basis.spot
    return basis.spot + (value - 1) * 2 * span
  }

  // Both the file and bound study use decimal strings. Scale with fixed-point
  // arithmetic so reserves and trade inputs retain their token precision.
  const scale = 10n ** 18n
  function fixed(value: string) {
    const [whole, fraction = ''] = value.split('.')
    return BigInt(whole) * scale + BigInt(fraction.padEnd(18, '0'))
  }
  function tokenAnchor(token: Snapshot['base']) {
    return BigInt(token.raw) * 10n ** BigInt(18 - token.decimals)
  }
  function quantity(value: string, anchor: bigint, relative: boolean) {
    if (!relative || Number(value) === 0) return value
    if (anchor <= 0n)
      throw Error(
        'A relative amount needs a positive balance or payoff anchor.',
      )
    const scaled = encode
      ? (fixed(value) * scale + anchor / 2n) / anchor
      : (fixed(value) * anchor + scale / 2n) / scale
    if (scaled === 0n)
      throw Error('A translated amount is below the supported precision.')
    return (
      (scaled / scale).toString() +
      '.' +
      (scaled % scale).toString().padStart(18, '0')
    ).replace(/\.?0+$/, '')
  }
  const relative = units.checkpoints === 'relative'
  const base = tokenAnchor(basis.base)
  const quote = tokenAnchor(basis.quote)
  const portfolio =
    (base *
      fixed(
        basis.spot.toLocaleString('en-US', {
          useGrouping: false,
          maximumFractionDigits: 18,
        }),
      )) /
      scale +
    quote
  const depth = study.depth
  return {
    study: validStudy.parse({
      ...study,
      checkpoints: study.checkpoints.map((point) => ({
        ...point,
        price: price(point.price),
        target: quantity(point.target, portfolio, relative),
        tolerance: quantity(point.tolerance, portfolio, relative),
      })),
      reserve: quantity(study.reserve, quote, units.reserve === 'relative'),
      depth:
        depth.kind === 'trade'
          ? {
              ...depth,
              baseInput: quantity(
                depth.baseInput,
                base,
                units.trade === 'relative',
              ),
              quoteInput: quantity(
                depth.quoteInput,
                quote,
                units.trade === 'relative',
              ),
            }
          : depth.kind === 'band'
            ? { ...depth, lower: price(depth.lower), upper: price(depth.upper) }
            : depth,
    }),
    payoffLatitude: quantity(preferences.payoffLatitude, portfolio, relative),
  }
}

export function createBlueprint(
  name: Blueprint['name'],
  study: Study,
  preferences: Preferences,
  basis: Snapshot,
  units: BlueprintUnits,
  selected?: string,
) {
  const converted = mapStudy(
    validStudy.parse(study),
    mandatePreferences.parse(preferences),
    basis,
    units,
    true,
  )
  return blueprint.parse({
    version: 1,
    name,
    units,
    tokenUnits: blueprint.shape.tokenUnits.safeParse({
      base: basis.base.symbol,
      quote: basis.quote.symbol,
    }).data,
    study: converted.study,
    preferences: {
      priority: preferences.priority,
      payoffLatitude: converted.payoffLatitude,
      unresolved: preferences.unresolved.map(({ field }) => field),
    },
    selected: study.checkpoints.some(({ id }) => id === selected)
      ? selected
      : undefined,
  })
}

export function bindBlueprint(design: Blueprint, basis: Snapshot) {
  const converted = mapStudy(
    design.study,
    design.preferences,
    basis,
    design.units,
    false,
  )
  return {
    study: converted.study,
    preferences: mandatePreferences.parse({
      priority: design.preferences.priority,
      payoffLatitude: converted.payoffLatitude,
      unresolved: design.preferences.unresolved.map((field) => ({
        field,
        question: 'Confirm this requirement in the mandate.',
      })),
    }),
  }
}
