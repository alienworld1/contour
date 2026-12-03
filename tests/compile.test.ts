import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  compileResult,
  example,
  initialRequest,
} from '../packages/contracts/compile.ts'
import type { CompileRequest } from '../packages/contracts/compile.ts'

const gateway = 'http://127.0.0.1:' + (process.env.PORT ?? '4174')

function post(path: string, body: object) {
  return fetch(gateway + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function compile(edits: Partial<CompileRequest> = {}) {
  const request = { ...initialRequest, ...edits }
  const response = await post('/api/compile', request)
  assert.equal(response.status, 200)
  const result = compileResult.parse(await response.json())
  assert.equal(result.revision, request.revision)
  assert.equal(result.purpose, 'evaluation-only')
  return result
}

test('conserves both starting assets and anchors payoff at the starting price', async () => {
  const result = await compile()
  assert.ok(result.status === 'compiled', JSON.stringify(result))
  assert.ok(result.position)
  assert.ok(
    Math.abs(
      result.freeBase +
        result.position.baseCommitted -
        Number(example.base.amount),
    ) < 1e-8,
  )
  assert.ok(
    Math.abs(
      result.freeQuote +
        result.position.quoteCommitted -
        Number(example.quote.amount),
    ) < 1e-6,
  )
  assert.ok(result.freeQuote >= 4500)
  assert.equal(result.startingValue, 20_000)
  const atSpot = result.curve.find(
    (point) => point.price === Number(example.spotPrice),
  )
  assert.deepEqual(atSpot, { price: 100, hold: 20_000, compiled: 20_000 })
  assert.ok(result.curve.every((point) => point.compiled <= point.hold + 1e-6))
  assert.deepEqual(await compile(), result)
})

test('changing a checkpoint or tightening the reserve changes the compiled curve', async () => {
  const baseline = await compile()
  const edited = await compile({
    revision: 1,
    checkpoints: [
      { target: '17300', exact: false },
      initialRequest.checkpoints[1],
    ],
  })
  const restricted = await compile({ revision: 2, reserve: '9500' })
  assert.ok(baseline.status === 'compiled')
  assert.ok(edited.status === 'compiled')
  assert.ok(restricted.status === 'compiled')
  assert.notDeepEqual(edited.curve, baseline.curve)
  assert.notDeepEqual(restricted.curve, baseline.curve)
  assert.ok(restricted.freeQuote + 1e-6 >= 9500)
  assert.ok(restricted.position && baseline.position)
  assert.ok(
    restricted.position.quoteCommitted < baseline.position.quoteCommitted,
  )
})

test('retains a feasible exact checkpoint and refuses a checkpoint above the hold line', async () => {
  const pinned = await compile({
    checkpoints: [
      { target: '17200', exact: true },
      initialRequest.checkpoints[1],
    ],
  })
  assert.ok(pinned.status === 'compiled')
  assert.ok(Math.abs((pinned.checkpoints[0]?.compiled ?? 0) - 17_200) < 1e-6)

  const impossible = await compile({
    revision: 3,
    checkpoints: [
      initialRequest.checkpoints[0],
      { target: '23000', exact: true },
    ],
  })
  assert.ok(impossible.status === 'infeasible')
  assert.match(impossible.reason, /at 125.*hold line.*22,500/i)
})

test('reports incompatible exact constraints and diagnoses excessive reserve', async () => {
  const result = await compile({
    checkpoints: [
      { target: '17500', exact: true },
      { target: '22300', exact: true },
    ],
  })
  assert.ok(result.status === 'infeasible')
  assert.match(result.reason, /different liquidity amounts/)
  const reserve = await compile({ reserve: '10000.01' })
  assert.ok(reserve.status === 'infeasible')
  assert.match(reserve.reason, /lower the reserve/i)
})

test('keeps a zero-range hold when the entire quote balance must stay free', async () => {
  const result = await compile({ reserve: '10000' })
  assert.ok(result.status === 'compiled')
  assert.equal(result.position, null)
  assert.equal(result.freeQuote, 10_000)
  assert.ok(result.curve.every((point) => point.hold === point.compiled))
})

test('rejects malformed and signing fields and exposes no execution routes', async () => {
  assert.equal(
    (await post('/api/compile', { ...initialRequest, reserve: 'NaN' })).status,
    400,
  )
  assert.equal(
    (await post('/api/compile', { ...initialRequest, snapshotId: 'live' }))
      .status,
    400,
  )
  assert.equal(
    (await post('/api/compile', { ...initialRequest, signer: 'external' }))
      .status,
    400,
  )
  assert.equal((await post('/api/wallet/review', {})).status, 404)
  assert.equal((await post('/api/operator/execute', {})).status, 404)
})
