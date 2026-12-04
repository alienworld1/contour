import { isAddressEqual } from 'viem'
import type { Address } from 'viem'
import type {
  AgentEnvelope,
  AgentPosition,
  AgentStep,
} from '../contracts/agent.ts'
import type { Plan, Position, Snapshot, Study } from '../contracts/compile.ts'
import {
  liquidityForAmounts,
  liquidityScale,
  reserveRaw,
  startingAmounts,
} from '../protocol/math.ts'
import { AgentRefusal, feeCaps, feeTier } from '../protocol/hedera-agent.ts'

export type Pair = [bigint, bigint]
export const strings = (pair: Pair): [string, string] => [
  String(pair[0]),
  String(pair[1]),
]
export const ordered = <T>(a: T, b: T, baseIsToken0: boolean): [T, T] =>
  baseIsToken0 ? [a, b] : [b, a]
export const add = (a: Pair, b: Pair): Pair => [a[0] + b[0], a[1] + b[1]]
export const totals = (amounts: Pair[]) => amounts.reduce(add, [0n, 0n])
export const funds = (basis: Snapshot) =>
  ordered(BigInt(basis.base.raw), BigInt(basis.quote.raw), basis.baseIsToken0)
export const decimals = (basis: Snapshot) =>
  ordered(basis.base.decimals, basis.quote.decimals, basis.baseIsToken0)
export const gasRaw = (basis: Snapshot) =>
  basis.gas?.symbol === 'HBAR' ? reserveRaw(basis.gas.amount, 8) : 0n

export function checkBinding(
  basis: Snapshot,
  envelope: AgentEnvelope,
  address: Address,
  study: Study,
) {
  if (
    basis.market !== 'hedera' ||
    basis.provenance !== 'live pool' ||
    basis.balances !== 'account' ||
    basis.account?.toLowerCase() !== address.toLowerCase() ||
    !isAddressEqual(envelope.recipient, address)
  )
    throw new AgentRefusal(
      'The recipient and live Hedera snapshot must match the dedicated operator.',
    )
  if (basis.feePpm !== feeTier || basis.tickSpacing !== 60)
    throw new AgentRefusal(
      'The snapshot does not use the supported SaucerSwap V2 pool.',
    )
  const minQuote = BigInt(envelope.minQuote)
  if (
    minQuote < reserveRaw(study.reserve, basis.quote.decimals) ||
    minQuote > BigInt(basis.quote.raw)
  )
    throw new AgentRefusal(
      'Authorized quote reserve conflicts with the mandate or balance.',
    )
  if (
    BigInt(envelope.gasBuffer) === 0n ||
    BigInt(envelope.maxFees) === 0n ||
    gasRaw(basis) < BigInt(envelope.gasBuffer) + BigInt(envelope.maxFees)
  )
    throw new AgentRefusal(
      'HBAR cannot cover the authorized fees and gas buffer.',
    )
}

export function exactRange(position: Position, basis: Snapshot) {
  if (
    position.ticks[0] >= position.ticks[1] ||
    position.ticks.some((tick) => tick % basis.tickSpacing !== 0)
  )
    throw new AgentRefusal('The selected ticks are unsupported.')
  const maximum = ordered(
    BigInt(position.baseRaw),
    BigInt(position.quoteRaw),
    basis.baseIsToken0,
  )
  const liquidity = liquidityForAmounts(
    position.ticks,
    basis.sqrtPriceX96,
    maximum,
  )
  if (liquidity === 0n || liquidity >= 1n << 127n)
    throw new AgentRefusal('The V2 amount limits cannot mint this range.')
  const [base, quote] = startingAmounts(position.ticks, liquidity, basis)
  const minimum = ordered(base, quote, basis.baseIsToken0)
  if (minimum.some((value, index) => value > (maximum[index] ?? 0n)))
    throw new AgentRefusal('V2 rounding exceeds the selected token limits.')
  return {
    maximum,
    minimum,
    position: {
      ...position,
      liquidity: Number(liquidity) / liquidityScale(basis),
      liquidityRaw: liquidity.toString(),
      baseRaw: base.toString(),
      quoteRaw: quote.toString(),
    },
  }
}

export function checkPool(
  previous: Snapshot,
  fresh: Snapshot,
  included: AgentPosition[],
  study: Study,
) {
  if (
    fresh.feePpm !== previous.feePpm ||
    fresh.tickSpacing !== previous.tickSpacing ||
    fresh.sqrtPriceX96 !== previous.sqrtPriceX96
  )
    throw new AgentRefusal(
      `Pool price or fee changed (${previous.spot.toPrecision(8)} → ${fresh.spot.toPrecision(8)}). Refresh and reconvene.`,
    )
  if (study.depth.kind !== 'trade') return
  const a = previous.coverage
  const b = fresh.coverage
  if (
    !a ||
    !b ||
    a.currentTick !== b.currentTick ||
    a.lowerTick !== b.lowerTick ||
    a.upperTick !== b.upperTick
  )
    throw new AgentRefusal(
      'Live trade depth is unavailable. Refresh and reconvene.',
    )
  const net = new Map(a.initialized.map(({ tick, net }) => [tick, BigInt(net)]))
  let active = BigInt(a.active)
  for (const {
    ticks: [lower, upper],
    liquidity,
  } of included) {
    const units = BigInt(liquidity)
    if (lower <= a.currentTick && a.currentTick < upper) active += units
    net.set(lower, (net.get(lower) ?? 0n) + units)
    net.set(upper, (net.get(upper) ?? 0n) - units)
  }
  for (const tick of b.initialized)
    if ((net.get(tick.tick) ?? 0n) === BigInt(tick.net)) net.delete(tick.tick)
    else throw new AgentRefusal('Market depth drifted. Refresh and reconvene.')
  if (
    active !== BigInt(b.active) ||
    [...net.values()].some((value) => value !== 0n)
  )
    throw new AgentRefusal('Market depth drifted. Refresh and reconvene.')
}

export function checkSpend(
  envelope: AgentEnvelope,
  steps: AgentStep[],
  next: { kind: keyof typeof feeCaps; protocolFee?: bigint }[],
  gas: bigint,
) {
  const spent = steps.reduce((sum, step) => {
    const network = BigInt(step.observedFee ?? step.fee ?? '0')
    const protocol =
      step.state === 'failed' ? 0n : BigInt(step.protocolFee ?? '0')
    return sum + network + protocol
  }, 0n)
  const reserved = next.reduce(
    (sum, { kind, protocolFee }) => sum + feeCaps[kind] + (protocolFee ?? 0n),
    0n,
  )
  if (
    steps.length + next.length > envelope.maxTransactions ||
    spent + reserved > BigInt(envelope.maxFees)
  )
    throw new AgentRefusal(
      'The transaction or HBAR fee budget cannot cover the remaining operations.',
    )
  if (gas < reserved + BigInt(envelope.gasBuffer))
    throw new AgentRefusal(
      'HBAR cannot cover the remaining fees and gas buffer.',
    )
}

export function checkTokens(
  envelope: AgentEnvelope,
  selected: Plan,
  basis: Snapshot,
  minted: AgentPosition[],
  remaining: Pair[],
) {
  if (selected.positions.length > envelope.maxPositions)
    throw new AgentRefusal(
      'The selected plan exceeds the authorized position count.',
    )
  const committed = totals(
    minted.map(({ debits }) => [BigInt(debits[0]), BigInt(debits[1])]),
  )
  const required = totals(remaining)
  if (
    add(committed, required).some(
      (value, i) => value > BigInt(envelope.maxTokens[i] ?? '0'),
    )
  )
    throw new AgentRefusal(
      'The selected plan exceeds the authorized token commitments.',
    )
  const money = funds(basis)
  const free: Pair = [money[0] - required[0], money[1] - required[1]]
  if (free[basis.baseIsToken0 ? 1 : 0] < BigInt(envelope.minQuote))
    throw new AgentRefusal(
      'The remaining commitments would breach the quote reserve.',
    )
  if (free.some((value) => value < 0n))
    throw new AgentRefusal(
      'Token balances cannot cover the remaining commitments.',
    )
}
