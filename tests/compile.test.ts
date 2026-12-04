import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decodeAbiParameters,
  decodeFunctionData,
  getAddress,
  parseAbiParameters,
} from 'viem'
import {
  compileResult,
  concavity,
  example,
} from '../packages/contracts/compile.ts'
import type {
  CompileRequest,
  Plan,
  Snapshot,
} from '../packages/contracts/compile.ts'
import { checkpointWall, inventoryAt } from '../packages/contracts/geometry.ts'
import {
  compileContour,
  quantize,
  snapshotExpired,
} from '../packages/application/compile.ts'
import {
  candidatesFor,
  humanPrice,
  liquidityIntervals,
  startingAmounts,
  tickPrice,
} from '../packages/protocol/math.ts'

import {
  actionsParams,
  checkFreshMint,
  mintBatch,
  poolKeyParam,
  positionAbi,
  removeBatch,
} from '../packages/protocol/sepolia-wallet.ts'
import { sepoliaKey } from '../packages/protocol/pools.ts'
import type { ReviewedPosition } from '../packages/contracts/wallet.ts'

const gateway = 'http://127.0.0.1:' + (process.env.PORT ?? '4174')
const checkpoints = [
  { id: 'left', price: 75, target: '1680', pinned: false, tolerance: '0' },
  { id: 'right', price: 125, target: '2040', pinned: false, tolerance: '0' },
]
const initial: CompileRequest = {
  schemaVersion: 2,
  revision: 0,
  snapshotId: example.id,
  ceiling: 3,
  reserve: '450',
  checkpoints,
  depth: {
    kind: 'trade',
    direction: 'both',
    baseInput: '0.2',
    quoteInput: '20',
    maxMove: 2,
  },
}

function post(path: string, body: object) {
  return fetch(gateway + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function compile(edits: Partial<CompileRequest> = {}) {
  const request = { ...initial, ...edits }
  const response = await post('/api/compile', request)
  assert.equal(response.status, 200)
  const result = compileResult.parse(await response.json())
  assert.equal(result.revision, request.revision)
  assert.equal(result.purpose, 'evaluation-only')
  return result
}

function compiled<T extends { status: string }>(
  plan: T,
): asserts plan is T & Plan {
  assert.equal(plan.status, 'compiled', JSON.stringify(plan))
}

test('conserves raw balances and respects reserve across deterministic ceiling comparisons', async () => {
  const first = await compile()
  const actual = await compile()
  assert.deepEqual(first.alternatives, actual.alternatives)
  assert.ok(first.candidates.length <= 8)
  assert.ok(
    first.candidates.every((r) =>
      r.ticks.every((tick) => tick % example.tickSpacing === 0),
    ),
  )
  let previousError = Infinity
  for (const [ceiling, plan] of first.alternatives.entries()) {
    compiled(plan)
    assert.ok(plan.positions.length <= ceiling)
    if (ceiling === 0) assert.equal(plan.positions.length, 0)
    for (const token of ['base', 'quote'] as const) {
      const committed: bigint = plan.positions.reduce(
        (total, pos) =>
          total + BigInt(pos[token === 'base' ? 'baseRaw' : 'quoteRaw']),
        0n,
      )
      assert.equal(
        committed +
          BigInt(token === 'base' ? plan.freeBaseRaw : plan.freeQuoteRaw),
        BigInt(example[token].raw),
      )
    }
    assert.ok(plan.freeQuote >= 450)
    assert.ok(plan.maxError <= previousError + 1e-7)
    previousError = plan.maxError
    const spot = plan.curve.find((point) => point.price === 100)
    assert.ok(spot && Math.abs(spot.compiled - 2_000) < 5e-6)
    assert.ok(plan.curve.every((p) => p.compiled <= p.hold + 1e-6))
  }
  compiled(first.alternatives[2])
  assert.equal(first.alternatives[2].positions.length, 2)
  assert.equal(
    first.alternatives[2].planId,
    first.alternatives[3].status === 'compiled'
      ? first.alternatives[3].planId
      : '',
  )
})

test('checkpoint and reserve edits change the allocation and scrubber inventory is reversible', async () => {
  const baseline = (await compile()).alternatives[3]
  const edit = (
    await compile({
      revision: 1,
      checkpoints: [{ ...checkpoints[0], target: '1730' }, checkpoints[1]],
    })
  ).alternatives[3]
  const tight = (await compile({ revision: 2, reserve: '950' })).alternatives[3]
  compiled(baseline)
  compiled(edit)
  compiled(tight)
  assert.notDeepEqual(edit.curve, baseline.curve)
  assert.notDeepEqual(tight.curve, baseline.curve)
  assert.ok(tight.freeQuote >= 950)
  const low = inventoryAt(baseline, 78)
  const high = inventoryAt(baseline, 125)
  assert.ok(low.insideBase > high.insideBase)
  assert.ok(low.insideQuote < high.insideQuote)
  assert.deepEqual(inventoryAt(baseline, 78), low)
  assert.ok(
    baseline.curve.every(
      (point) =>
        Math.abs(point.compiled - inventoryAt(baseline, point.price).value) <
        1e-8,
    ),
  )
})

test('retains hard pins and tolerance, refuses rounding violations, and explains binding limits', async () => {
  const valid = (
    await compile({
      checkpoints: [
        { ...checkpoints[0], target: '1750', pinned: true },
        { ...checkpoints[1], target: '2250', pinned: true },
      ],
    })
  ).alternatives[3]
  compiled(valid)
  assert.equal(valid.checkpoints[0].difference, 0)
  assert.equal(valid.checkpoints[1].difference, 0)
  const tolerated = (
    await compile({
      checkpoints: [
        { ...checkpoints[0], target: '1750', pinned: true, tolerance: '0.01' },
        { ...checkpoints[1], target: '2190', pinned: true, tolerance: '0.01' },
      ],
    })
  ).alternatives[3]
  compiled(tolerated)
  assert.ok(
    tolerated.checkpoints.every((point) => Math.abs(point.difference) <= 0.01),
  )
  const rounded = (
    await compile({
      depth: { kind: 'none' },
      checkpoints: [
        { ...checkpoints[0], target: '1750', pinned: true },
        {
          ...checkpoints[1],
          target: '2190',
          pinned: true,
          tolerance: '0.0001',
        },
      ],
    })
  ).alternatives[3]
  assert.ok(rounded.status === 'infeasible')
  assert.equal(rounded.category, 'rounding')
  const impossible = (
    await compile({
      checkpoints: [{ ...checkpoints[1], target: '2300', pinned: true }],
    })
  ).alternatives[3]
  assert.ok(impossible.status === 'infeasible')
  assert.equal(impossible.category, 'geometry')
  assert.match(impossible.reason, /hold line.*2,250/i)
  const reserve = (await compile({ reserve: '1000.01' })).alternatives[3]
  assert.ok(reserve.status === 'infeasible')
  assert.match(reserve.reason, /available quote balance by 0\.01/i)
  assert.equal(reserve.diagnosis?.maxReserveQuote, 1000)
  assert.ok(Math.abs((reserve.diagnosis?.shortfallQuote ?? 0) - 0.01) < 1e-6)
  const points = [
    { id: 'a', price: 1750, target: '24000', pinned: true, tolerance: '0' },
    { id: 'b', price: 2500, target: '30000', pinned: true, tolerance: '0' },
    { id: 'c', price: 3500, target: '39000', pinned: false, tolerance: '0' },
  ]
  const wall = checkpointWall(concavity, points, points[2])
  assert.equal(wall?.rule, 'Concavity')
  assert.equal(wall?.limit, 38000)
  assert.deepEqual(
    wall?.guides.map((p) => p.price),
    [1750, 2500],
  )
})

test('integrates both directed requirements and reports movement, fee and effective price separately', async () => {
  const result = await compile({
    depth: {
      kind: 'trade',
      direction: 'both',
      baseInput: '0.5',
      quoteInput: '50',
      maxMove: 2,
    },
  })
  const plan = result.alternatives[2]
  compiled(plan)
  assert.equal(plan.trades.length, 2)
  for (const trade of plan.trades) {
    assert.ok(trade.move <= 2 + 1e-9)
    assert.ok(trade.holdMove && trade.holdMove > trade.move)
    assert.ok(trade.averagePrice !== null)
    assert.ok(Math.abs(trade.input * 0.003 - trade.fee) < 1e-10)
    assert.ok(
      trade.existingCapacity + trade.proposedCapacity >=
        trade.input - trade.fee - 1e-8,
    )
    assert.ok(
      trade.direction === 'base' ? trade.terminal < 100 : trade.terminal > 100,
    )
  }
  assert.equal(result.alternatives[0].status, 'infeasible')
  assert.equal(result.alternatives[0].diagnosis?.minCeilingNeeded, 1)
})

test('enforces full-band depth, including boundaries and overlapping positions', async () => {
  const result = await compile({
    depth: { kind: 'band', lower: 84, upper: 119, minimum: 50 },
  })
  assert.equal(result.alternatives[0].status, 'infeasible')
  const plan = result.alternatives[3]
  compiled(plan)
  assert.ok((plan.bandMinimum ?? 0) >= 50 - 1e-10)
  for (const section of plan.proposed) {
    const active = plan.positions.filter(
      (r) => r.lower <= section.lower && r.upper > section.lower,
    )
    assert.ok(
      Math.abs(
        section.liquidity - active.reduce((sum, r) => sum + r.liquidity, 0),
      ) < 1e-8,
    )
    if (section.lower < 119 && section.upper > 84)
      assert.ok(section.liquidity >= 50 - 1e-10)
  }
  assert.ok(
    plan.proposed.some(
      (s) =>
        plan.positions.filter((r) => r.lower <= s.lower && r.upper > s.lower)
          .length > 1,
    ),
  )
})

test('distinguishes missing coverage, zero depth, unsupported fees and stale snapshots', async () => {
  const request: CompileRequest = {
    ...initial,
    depth: {
      kind: 'trade',
      direction: 'quote',
      baseInput: '0',
      quoteInput: '10',
      maxMove: 2,
    },
  }
  for (const context of [
    { ...example, existing: null },
    { ...example, feePpm: null },
  ]) {
    const unsupported = (await compileContour(request, context)).alternatives[3]
    assert.ok(unsupported.status === 'unavailable')
    assert.equal(unsupported.category, 'unsupported')
  }
  const empty = {
    ...example,
    existing: [{ lower: 60, upper: 160, liquidity: 0 }],
  }
  const emptyResult = await compileContour(request, empty)
  assert.equal(emptyResult.alternatives[0].status, 'infeasible')
  const withDepth = emptyResult.alternatives[3]
  compiled(withDepth)
  assert.equal(withDepth.trades[0].existingCapacity, 0)
  const now = Date.now()
  assert.equal(
    snapshotExpired(
      { ...example, observedAt: new Date(now - 239_000).toISOString() },
      now,
    ),
    false,
  )
  const stale = (
    await compileContour(request, {
      ...example,
      observedAt: new Date(now - 240_000).toISOString(),
    })
  ).alternatives[3]
  assert.ok(stale.status === 'unavailable')
  assert.equal(stale.category, 'stale')
})

test('tick and amount orientation handles 6/8/18 decimals, and quantization honors base and reserve caps', () => {
  const q96 = '79228162514264337593543950336'
  const first: Snapshot = {
    ...example,
    base: { symbol: 'A', decimals: 18, raw: '100000000000000000000' },
    quote: { symbol: 'B', decimals: 6, raw: '1000000' },
    sqrtPriceX96: q96,
    spot: 1e12,
  }
  const reverse: Snapshot = {
    ...first,
    base: first.quote,
    quote: first.base,
    baseIsToken0: false,
    spot: 1e-12,
  }
  assert.equal(humanPrice(q96, first), 1e12)
  assert.equal(humanPrice(q96, reverse), 1e-12)
  assert.ok(tickPrice(-60, first) < tickPrice(60, first))
  assert.ok(tickPrice(-60, reverse) > tickPrice(60, reverse))
  const ticks: [number, number] = [-60, 60]
  const direct = startingAmounts(ticks, 10n ** 18n, first)
  const flipped = startingAmounts(ticks, 10n ** 18n, reverse)
  assert.deepEqual(direct, [...flipped].reverse())
  assert.deepEqual(startingAmounts(ticks, 1n, example), [1n, 1n])
  const candidate = {
    ticks,
    lower: tickPrice(-60, example),
    upper: tickPrice(60, example),
  }
  const nearLimit = quantize(example, '999.9999989', [
    { candidate, liquidity: 1e9 },
  ])
  assert.ok(nearLimit)
  assert.equal(nearLimit.freeQuoteRaw, '999999999')
  assert.equal(nearLimit.positions[0].quoteRaw, '1')
  assert.equal(
    quantize(example, '1000.0000001', [{ candidate, liquidity: 1 }]),
    undefined,
  )
  assert.ok(candidatesFor(example, initial).every((r) => r.lower < r.upper))
  const coverage = {
    lowerTick: -180,
    upperTick: 180,
    currentTick: -1,
    active: '10000000',
    initialized: [
      { tick: -120, net: '10000000' },
      { tick: 0, net: '-5000000' },
      { tick: 120, net: '-5000000' },
    ],
  }
  const up = liquidityIntervals(coverage, example)
  const down = liquidityIntervals(coverage, {
    ...example,
    base: example.quote,
    quote: example.base,
    baseIsToken0: false,
  })
  assert.deepEqual(
    up.map((r) => r.liquidity),
    [0, 1, 0.5, 0],
  )
  assert.deepEqual(
    down.map((r) => r.liquidity),
    [0, 0.5, 1, 0],
  )
})

test('rejects malformed external data and exposes no server signing route', async () => {
  assert.equal(
    (await post('/api/compile', { ...initial, reserve: 'NaN' })).status,
    400,
  )
  assert.equal(
    (await post('/api/compile', { ...initial, signer: 'external' })).status,
    400,
  )
  assert.equal(
    (await post('/api/compile', { ...initial, snapshotId: 'missing' })).status,
    409,
  )
  assert.equal(
    (
      await post('/api/compile', {
        ...initial,
        checkpoints: [checkpoints[0], checkpoints[0]],
      })
    ).status,
    400,
  )
  assert.equal(
    (await fetch(gateway + '/api/snapshot?market=mainnet')).status,
    400,
  )
  assert.equal((await post('/api/wallet/review', {})).status, 400)
  assert.equal((await post('/api/wallet/sign', {})).status, 404)
  assert.equal((await post('/api/operator/execute', {})).status, 404)
})

test('wallet calldata keeps exact per-position limits, owner, and settlement within one batch', () => {
  const owner = getAddress('0x1234567890123456789012345678901234567890')
  const positions: ReviewedPosition[] = [
    {
      id: '100',
      ticks: [168720, 168780],
      liquidity: '20004100',
      amounts: ['100', '67'],
      limits: ['100', '67'],
    },
    {
      id: '101',
      ticks: [168780, 168840],
      liquidity: '18001000',
      amounts: ['200', '0'],
      limits: ['200', '0'],
    },
  ]
  const deadline = 1_900_000_000
  const mint = decodeFunctionData({
    abi: positionAbi,
    data: mintBatch(owner, positions, deadline),
  })
  assert.equal(mint.functionName, 'modifyLiquidities')
  assert.equal(mint.args[1], BigInt(deadline))
  const [mintOps, mintArgs] = decodeAbiParameters(actionsParams, mint.args[0])
  assert.equal(mintOps, '0x02020d')
  assert.equal(mintArgs.length, 3)
  const range = parseAbiParameters(
    `${poolKeyParam}, int24, int24, uint256, uint128, uint128, address, bytes`,
  )
  assert.deepEqual(decodeAbiParameters(range, mintArgs[0]), [
    sepoliaKey,
    168720,
    168780,
    20004100n,
    100n,
    67n,
    owner,
    '0x',
  ])
  assert.deepEqual(decodeAbiParameters(range, mintArgs[1]), [
    sepoliaKey,
    168780,
    168840,
    18001000n,
    200n,
    0n,
    owner,
    '0x',
  ])
  assert.deepEqual(
    decodeAbiParameters(parseAbiParameters('address,address'), mintArgs[2]),
    [sepoliaKey.currency0, sepoliaKey.currency1],
  )

  const withdrawal = [
    { ...positions[0], limits: ['99', '66'] as [string, string] },
  ]
  const burn = decodeFunctionData({
    abi: positionAbi,
    data: removeBatch(owner, withdrawal, deadline),
  })
  assert.equal(burn.functionName, 'modifyLiquidities')
  assert.equal(burn.args[1], BigInt(deadline))
  const [burnOps, burnArgs] = decodeAbiParameters(actionsParams, burn.args[0])
  assert.equal(burnOps, '0x0311')
  assert.deepEqual(
    decodeAbiParameters(
      parseAbiParameters('uint256,uint128,uint128,bytes'),
      burnArgs[0],
    ),
    [100n, 99n, 66n, '0x'],
  )
  assert.deepEqual(
    decodeAbiParameters(
      parseAbiParameters('address,address,address'),
      burnArgs[1],
    ),
    [sepoliaKey.currency0, sepoliaKey.currency1, owner],
  )
})

test('wallet rejects changed pool state, insufficient freshness, and arbitrary removal inputs', async () => {
  const none = { kind: 'none' } as const
  assert.doesNotThrow(() => checkFreshMint(example, example, none))
  assert.throws(
    () =>
      checkFreshMint(
        example,
        { ...example, sqrtPriceX96: '1', spot: 101 },
        none,
      ),
    /Pool price changed/,
  )
  assert.throws(
    () => checkFreshMint(example, { ...example, feePpm: null }, none),
    /pool fee changed/,
  )
  assert.throws(
    () =>
      checkFreshMint(
        example,
        { ...example, quote: { ...example.quote, raw: '0' } },
        none,
      ),
    /balance changed/,
  )
  assert.throws(
    () => checkFreshMint(example, example, initial.depth),
    /Market depth changed/,
  )
  const account = '0x1234567890123456789012345678901234567890'
  const unknown = await post('/api/wallet/review', {
    kind: 'mint',
    account,
    planId: 'a'.repeat(24),
    snapshotId: 'c42aa744-c2db-48e0-828e-f44662959cf0',
  })
  assert.equal(unknown.status, 409)
  const invalid = await post('/api/wallet/review', {
    kind: 'remove',
    account,
    ids: ['100', '100'],
  })
  assert.equal(invalid.status, 400)
})
