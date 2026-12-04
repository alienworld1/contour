import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  checkDecision,
  deliberate,
  eligiblePlans,
  interpretMandate,
  newRun,
} from '../packages/application/committee.ts'
import type { Model } from '../packages/application/gemini.ts'
import { compileContour } from '../packages/application/compile.ts'
import {
  committeeRequest,
  committeeRun,
} from '../packages/contracts/committee.ts'
import type { CommitteeRequest } from '../packages/contracts/committee.ts'
import { example } from '../packages/contracts/compile.ts'

function request() {
  return committeeRequest.parse({
    schemaVersion: 1,
    design: {
      schemaVersion: 2,
      snapshotId: example.id,
      revision: 0,
      reserve: '450',
      ceiling: 2,
      checkpoints: [
        {
          id: 'left',
          price: 75,
          target: '1680',
          pinned: false,
          tolerance: '0',
        },
        {
          id: 'right',
          price: 125,
          target: '2040',
          pinned: false,
          tolerance: '0',
        },
      ],
      depth: {
        kind: 'trade',
        direction: 'both',
        baseInput: '0.5',
        quoteInput: '50',
        maxMove: 2,
      },
    },
    preferences: { priority: 'payoff', payoffLatitude: '15', unresolved: [] },
  })
}

const reply = (name: string, args: unknown) => ({
  name,
  args,
  input: 10,
  output: 5,
})
const references = (prompt: string) =>
  [...prompt.matchAll(/"planId":"([0-9a-f]{24})"/g)].map((match) => match[1])

function scripted({
  attack,
  interrupted,
}: { attack?: boolean; interrupted?: boolean } = {}): Model {
  let cfoTurns = 0
  let makerTurns = 0
  return {
    name: 'Scripted test fixture',
    async call(prompt, tools) {
      if (prompt.includes('Review the two actual proposals')) {
        if (prompt.includes('You are CFO.')) {
          const targetId = references(prompt)[1]
          return reply('request_revision', {
            targetId,
            reason: 'Compare at a higher resolution for a better payoff fit.',
            variant: {
              objective: 'payoff',
              ceiling: 2,
              ...(attack ? { reserve: '0' } : {}),
            },
          })
        }
        return reply('agree', { reason: 'The CFO plan is supported.' })
      }
      if (prompt.includes('Independently explore')) {
        const isCfo = prompt.includes('You are CFO.')
        if (isCfo && cfoTurns++ === 0)
          return reply('compile_variant', { objective: 'reserve', ceiling: 2 })
        if (!isCfo && makerTurns++ === 0) {
          if (interrupted) throw Error('Fixture provider interrupted.')
          return reply('compile_variant', { objective: 'depth', ceiling: 1 })
        }
        if (!isCfo) assert.equal(prompt.includes('CFO submitted'), false)
        const ids = references(prompt)
        return reply('submit_proposal', {
          planId: isCfo ? ids.at(-1) : ids[0],
          objective: isCfo ? 'reserve' : 'depth',
          rationale: 'A measured compromise on the shared test fixture.',
        })
      }
      const proposed = /"eligible":\["([0-9a-f]{24})"/.exec(prompt)?.[1]
      const tool = tools.find(
        ({ name }) => name === 'select_plan' || name === 'hold_allocation',
      )
      return reply(tool?.name ?? 'unknown', {
        planId: proposed,
        explanation: 'Follows the confirmed payoff priority.',
      })
    },
  }
}
const run = (input: CommitteeRequest, model = scripted(), basis = example) =>
  deliberate(newRun(input, basis, model), basis, model)

test('evaluates independent proposals, a challenge and both selected overlays on the shared compiler', async () => {
  const result = await run(request())
  assert.equal(result.status, 'complete', result.message ?? undefined)
  assert.equal(result.decision?.kind, 'SELECT')
  assert.equal(
    result.proposals.filter(({ version }) => version === 1).length,
    2,
  )
  assert.equal(
    result.proposals.filter(({ version }) => version === 2).length,
    1,
  )
  assert.equal(result.challenges.length, 1)
  assert.notEqual(
    result.proposals.find((p) => p.role === 'Market Maker' && p.version === 1)
      ?.planId,
    result.proposals.find((p) => p.role === 'Market Maker' && p.version === 2)
      ?.planId,
  )
  assert.equal(result.usage.solves, 3)
  assert.ok(result.usage.requests <= 12)
  assert.ok(committeeRun.safeParse(result).success)
  for (const plan of result.plans) {
    assert.ok(plan.freeQuote >= 450)
    assert.ok(plan.positions.length <= 2)
    assert.ok(plan.trades.every(({ move }) => move <= 2 + 1e-8))
  }
  const best = eligiblePlans(result, example)[0]
  assert.ok(best)
  assert.throws(() =>
    checkDecision(result, example, {
      kind: 'SELECT',
      planId: 'f'.repeat(24),
      explanation: 'Invented ID.',
    }),
  )
})

test('hard constraints cannot be edited through tools, and interrupted runs preserve completed work', async () => {
  const [attacked, interrupted] = await Promise.all([
    run(request(), scripted({ attack: true })),
    run(request(), scripted({ interrupted: true })),
  ])
  for (const result of [attacked, interrupted]) {
    assert.equal(result.status, 'interrupted')
    assert.equal(result.decision, null)
    assert.ok(result.plans.length)
    assert.ok(result.proposals.length)
  }
  assert.match(attacked.message ?? '', /invalid tool/)
  assert.equal(attacked.challenges.length, 0)
})

test('decides HOLD, asks for CLARIFY, reports binding INFEASIBLE and refuses stale input', async () => {
  const base = request()
  const healthy = structuredClone(base)
  healthy.design.checkpoints = []
  assert.ok(healthy.design.depth.kind === 'trade')
  healthy.design.depth.baseInput = '0.1'
  healthy.design.depth.quoteInput = '10'
  healthy.preferences.payoffLatitude = '0'
  const holding = await run(healthy)
  assert.equal(holding.decision?.kind, 'HOLD')
  assert.ok(
    holding.plans.find(
      (p) =>
        holding.decision?.kind === 'HOLD' &&
        p.planId === holding.decision.planId,
    )?.positions.length === 0,
  )

  const absent = await run({
    ...base,
    preferences: { ...base.preferences, priority: null },
  })
  assert.equal(absent.decision?.kind, 'CLARIFY')
  assert.equal(absent.usage.requests, 0)
  const short = await run({
    ...base,
    design: { ...base.design, reserve: '1001' },
  })
  assert.equal(short.decision?.kind, 'INFEASIBLE')
  assert.match(short.decision.explanation, /available quote balance/)
  assert.equal(short.usage.requests, 0)
  const old = await run(base, scripted(), {
    ...example,
    observedAt: '2024-01-01T00:00:00.000Z',
  })
  assert.equal(old.status, 'interrupted')
  assert.equal(old.decision, null)
  assert.match(old.message ?? '', /expired/)
})

test('validates inferred fields and keeps them separate from confirmation', async () => {
  const model: Model = {
    name: 'Fixture',
    async call() {
      return reply('draft_mandate', {
        reserve: '600',
        ceiling: 2,
        priority: 'reserve',
        unresolved: [
          {
            field: 'depth',
            question: 'What trade size should the pool support?',
          },
        ],
      })
    },
  }
  const draft = await interpretMandate(
    model,
    example,
    'Keep six hundred USDC. We need more depth.',
  )
  assert.equal(draft.reserve, '600')
  assert.equal(draft.checkpoints, null)
  assert.equal(draft.depth, null)
  assert.equal(draft.unresolved[0]?.field, 'depth')
  await assert.rejects(
    interpretMandate(
      {
        ...model,
        async call() {
          return reply('draft_mandate', {
            reserve: '-1',
            privateKey: 'unexpected',
          })
        },
      },
      example,
      'Synthetic malformed case.',
    ),
    /invalid tool/,
  )
})

test('alternate compiler priorities retain pinned payoff tolerances and soft reserveTarget', async () => {
  const design = request().design
  design.depth = { kind: 'none' }
  design.checkpoints[0] = {
    ...design.checkpoints[0],
    target: '1742.5',
    pinned: true,
    tolerance: '1',
  }
  for (const objective of ['reserve', 'depth'] as const) {
    const result = await compileContour(design, example, {
      preference: { objective, maxError: 100 },
    })
    const allocation = result.alternatives[2]
    assert.equal(allocation.status, 'compiled')
    assert.ok(Math.abs(allocation.checkpoints[0].difference) <= 1 + 1e-8)
    assert.ok(allocation.freeQuote >= 450)
  }
})

test('unconfigured server leaves advisory disabled and rejects malformed and stale submissions', async () => {
  const url = 'http://127.0.0.1:' + (process.env.PORT ?? '14174')
  const status = await fetch(url + '/api/committee/status')
  assert.deepEqual(await status.json(), { enabled: false, accessCode: false })
  const post = (payload: unknown) =>
    fetch(url + '/api/committee', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
  assert.equal(
    (await post({ ...request(), signature: 'unexpected' })).status,
    400,
  )
  assert.equal(
    (
      await post({
        ...request(),
        design: { ...request().design, snapshotId: 'old' },
      })
    ).status,
    409,
  )
  assert.equal((await post(request())).status, 503)
})
