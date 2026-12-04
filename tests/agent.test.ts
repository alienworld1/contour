import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { TopicMessageSubmitTransaction, TransactionId } from '@hiero-ledger/sdk'
import { createAgentExecution } from '../packages/application/agent-execution.ts'
import { openAgentJournal } from '../packages/application/agent-journal.ts'
import { newRun } from '../packages/application/committee.ts'
import { compileContour } from '../packages/application/compile.ts'
import { example } from '../packages/contracts/compile.ts'
import type { Snapshot } from '../packages/contracts/compile.ts'
import type { AgentEnvelope } from '../packages/contracts/agent.ts'
import type { CommitteeRequest } from '../packages/contracts/committee.ts'
import type {
  AgentTransaction,
  HederaAgent,
} from '../packages/protocol/hedera-agent.ts'
import {
  sqrtAtTick,
  startingAmounts,
  tickPrice,
} from '../packages/protocol/math.ts'

const address = '0x0000000000000000000000000000000000000100'
const basis: Snapshot = {
  ...example,
  market: 'hedera',
  provenance: 'live pool',
  balances: 'account',
  reference: 'Operator test fixture',
  account: address,
  gas: { symbol: 'HBAR', amount: '50' },
  observedAt: new Date().toISOString(),
  base: { symbol: 'WHBAR', raw: '9999999', decimals: 8 },
  quote: { symbol: 'SAUCE', raw: '0', decimals: 6 },
  sqrtPriceX96: '55097757893738116942427202916',
  spot: 48.36249359801037,
  domain: [37.83440155347392, 61.50967529866658],
}
const positions = [
  { ticks: [-7260, -7140] as [number, number], liquidity: 348759087n },
  { ticks: [-7140, -7020] as [number, number], liquidity: 281225005n },
]
const amountAt = (price: Snapshot, up: boolean) =>
  positions.map(({ ticks, liquidity }) =>
    startingAmounts(ticks, liquidity, price, up),
  )
const spent = amountAt(basis, true).reduce((sum, [base]) => sum + base, 0n)
const request: CommitteeRequest = {
  schemaVersion: 1,
  design: {
    schemaVersion: 2,
    snapshotId: basis.id,
    revision: 1,
    reserve: '0',
    ceiling: 2,
    depth: { kind: 'none' },
    checkpoints: [-7320, -7260, -7140, -7020, -6780, -6540, -6360].map(
      (tick, i) => {
        const price = tickPrice(tick, basis)
        const [base, quote] = amountAt(
          { ...basis, sqrtPriceX96: sqrtAtTick(tick) },
          false,
        ).reduce(
          ([base, quote], [x, y]) => [base + x, quote + y],
          [BigInt(basis.base.raw) - spent, 0n],
        )
        return {
          id: 'point-' + i,
          price,
          target: ((Number(base) / 1e8) * price + Number(quote) / 1e6).toFixed(
            12,
          ),
          pinned: false,
          tolerance: '0',
        }
      },
    ),
  },
  preferences: { priority: 'payoff', payoffLatitude: '0.0001', unresolved: [] },
}
const envelope: AgentEnvelope = {
  recipient: address,
  maxTokens: [basis.base.raw, basis.quote.raw],
  minQuote: '0',
  gasBuffer: '100000000',
  maxFees: '800000000',
  maxPositions: 2,
  maxTransactions: 8,
  minutes: 8,
}

const compilation = compileContour(request.design, basis)
async function runFor(
  kind: 'SELECT' | 'HOLD' | 'CLARIFY' | 'INFEASIBLE' = 'SELECT',
) {
  const result = await compilation
  const run = newRun(request, basis, {
    name: 'Scripted operator test',
    call: () => Promise.reject(Error('Unexpected model call.')),
  })
  const plan = result.alternatives[2]
  assert.equal(plan.status, 'compiled')
  assert.equal(plan.positions.length, 2)
  run.plans = [plan]
  run.status = 'complete'
  run.decision =
    kind === 'SELECT'
      ? {
          kind,
          explanation: 'Compiler fixture selection.',
          planId: plan.planId,
        }
      : kind === 'HOLD'
        ? {
            kind,
            explanation: 'Fixture hold.',
            planId:
              result.alternatives[0].status === 'compiled'
                ? result.alternatives[0].planId
                : plan.planId,
          }
        : kind === 'CLARIFY'
          ? { kind, field: 'priority', explanation: 'Fixture clarification.' }
          : { kind, explanation: 'Fixture infeasibility.' }
  return run
}

function harness(
  t: { after: (fn: () => void) => void },
  failure?: 'decision' | 'outcome' | 'second mint' | 'unknown',
) {
  const dir = mkdtempSync(join(tmpdir(), 'contour-agent-'))
  const path = join(dir, 'journal.sqlite')
  let journal = openAgentJournal(path)
  let base = BigInt(basis.base.raw)
  let allowance = 0n
  let count = 0
  let mints = 0
  let protocol = 95_000_000n
  const submitted: AgentTransaction[] = []
  const chain: HederaAgent = {
    identity: { account: '0.0.256', address, topic: '0.0.257' },
    verify: async () => {},
    verifyAssociations: async () => {},
    verifyTopic: async () => {},
    snapshot: async () => ({
      ...basis,
      base: { ...basis.base, raw: String(base) },
    }),
    funding: async () => ({
      gas: 5_000_000_000n,
      protocolFee: protocol,
      allowances: [allowance, 0n],
    }),
    gasBalance: async () => 5_000_000_000n,
    readPosition: async () => ({
      ticks: positions[0].ticks,
      liquidity: positions[0].liquidity,
      owed: [0n, 0n],
    }),
    prepare: async (intent) => {
      submitted.push(intent)
      return {
        transaction: new TopicMessageSubmitTransaction(),
        target: 'fixture',
      }
    },
    identify: () => {
      count += 1
      return {
        id: '0.0.256-1234567890-' + String(count).padStart(9, '0'),
        tx: TransactionId.generate('0.0.256'),
      }
    },
    broadcast: async () => {},
    reconcile: async (step, intent) => {
      if (failure === 'unknown' && intent.kind === 'mint') return
      if (failure === intent.kind) {
        failure = undefined
        return { ...step, state: 'failed', observedFee: '100' }
      }
      const result = {
        ...step,
        state: 'confirmed' as const,
        observedFee: '100',
      }
      if (intent.kind === 'approve') allowance = BigInt(intent.amounts[0])
      if (intent.kind === 'mint') {
        if (++mints === 2 && failure === 'second mint')
          return { ...step, state: 'failed', observedFee: '100' }
        base -= BigInt(intent.minimum[0])
        allowance -= BigInt(intent.minimum[0])
        return {
          ...result,
          position: {
            owner: '0.0.256',
            serial: String(mints),
            ticks: intent.position.ticks,
            liquidity: intent.position.liquidityRaw,
            amounts: intent.minimum,
            debits: intent.minimum,
          },
        }
      }
      if (intent.kind === 'decision' || intent.kind === 'outcome')
        return {
          ...result,
          audit: {
            topic: '0.0.257',
            timestamp: '1234567890.000000001',
            sequence: String(count),
          },
        }
      if (intent.kind === 'remove')
        return { ...result, collected: intent.minimum }
      return result
    },
    close: () => {},
  }
  let operator = createAgentExecution(chain, journal)
  t.after(() => {
    operator.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    get operator() {
      return operator
    },
    submitted,
    restart() {
      operator.close()
      journal = openAgentJournal(path)
      operator = createAgentExecution(chain, journal)
    },
    changeFailure() {
      failure = undefined
    },
    raiseFee() {
      protocol = 500_000_000n
    },
    checkLocked() {
      assert.throws(() => openAgentJournal(path), /locked/i)
    },
  }
}

async function settled(
  operator: ReturnType<typeof createAgentExecution>,
  id: string,
) {
  for (let i = 0; i < 80; i++) {
    const view = operator.view(id)
    if (!view.busy) return view
    await delay(50)
  }
  assert.fail('Execution did not settle.')
}

test('refuses recipient, reserve and excessive maintenance fee before signing', async (t) => {
  const h = harness(t)
  const run = await runFor()
  assert.throws(
    () =>
      h.operator.begin(run, basis, {
        ...envelope,
        recipient: '0x0000000000000000000000000000000000000001',
      }),
    /recipient/,
  )
  assert.throws(
    () => h.operator.begin(run, basis, { ...envelope, minQuote: '1' }),
    /reserve/,
  )
  h.operator.begin(run, basis, envelope)
  h.raiseFee()
  await h.operator.finish(run)
  assert.equal(h.operator.view(run.id).status, 'refused')
  assert.match(h.operator.view(run.id).message ?? '', /fee budget/)
  assert.deepEqual(h.submitted, [])
})

test('blocks liquidity signing if pre-sign HCS fails', async (t) => {
  const h = harness(t, 'decision')
  const run = await runFor()
  h.operator.begin(run, basis, envelope)
  h.checkLocked()
  await h.operator.finish(run)
  const view = h.operator.view(run.id)
  assert.equal(view.status, 'refused')
  assert.match(view.auditIssue ?? '', /HCS decision/)
  assert.deepEqual(
    h.submitted.map(({ kind }) => kind),
    ['decision'],
  )
})

test('reconciles two mints, retries HCS alone after restart, and removes separately', async (t) => {
  const h = harness(t, 'outcome')
  const run = await runFor()
  h.operator.begin(run, basis, envelope)
  await h.operator.finish(run)
  const first = h.operator.view(run.id)
  assert.equal(first.status, 'reconciled', first.message)
  assert.ok(first.deployed?.length)
  assert.ok(first.canRetryAudit)
  assert.deepEqual(
    first.steps.flatMap(({ position }) => position?.serial ?? []),
    ['1', '2'],
  )
  h.restart()
  h.operator.startAction(run.id, 'audit')
  const verified = await settled(h.operator, run.id)
  assert.equal(verified.auditIssue, undefined)
  assert.equal(verified.steps.filter(({ kind }) => kind === 'mint').length, 2)
  const result = verified.steps.find(
    ({ kind, audit }) => kind === 'outcome' && audit,
  )
  assert.ok(result?.audit)
  const review = await h.operator.review(run.id, '1')
  h.operator.startAction(run.id, 'remove', review.id)
  const removed = await settled(h.operator, run.id)
  assert.ok(removed.steps.at(-1)?.collected)
  assert.throws(
    () => h.operator.startAction(run.id, 'remove', review.id),
    /Review/,
  )
})

test('publishes partial positions when a later mint fails', async (t) => {
  const h = harness(t, 'second mint')
  const run = await runFor()
  h.operator.begin(run, basis, envelope)
  await h.operator.finish(run)
  const view = h.operator.view(run.id)
  assert.equal(view.status, 'partial', view.message)
  assert.equal(view.steps.filter(({ position }) => position).length, 1)
  const outcome = h.submitted.find(({ kind }) => kind === 'outcome')
  assert.ok(outcome && outcome.kind === 'outcome')
  assert.equal(JSON.parse(outcome.message).mints.length, 1)
})

test('looks up the exact transaction after restart and leaves explicit recovery for remaining ranges', async (t) => {
  const h = harness(t, 'unknown')
  const run = await runFor()
  h.operator.begin(run, basis, envelope)
  await h.operator.finish(run)
  const first = h.operator.view(run.id)
  assert.equal(first.status, 'unknown', first.message)
  const id = first.steps.at(-1)?.id
  h.restart()
  assert.equal(h.operator.view(run.id).steps.at(-1)?.id, id)
  assert.throws(
    () => h.operator.startAction(run.id, 'resume'),
    /checked decision/,
  )
  h.changeFailure()
  h.operator.startAction(run.id, 'check')
  const checked = await settled(h.operator, run.id)
  assert.equal(checked.status, 'partial')
  assert.equal(checked.steps.at(-1)?.id, id)
  assert.equal(h.submitted.filter(({ kind }) => kind === 'mint').length, 1)
  h.operator.startAction(run.id, 'resume')
  const done = await settled(h.operator, run.id)
  assert.equal(done.status, 'reconciled', done.message)
  assert.equal(h.submitted.filter(({ kind }) => kind === 'mint').length, 2)
})

for (const decision of ['HOLD', 'CLARIFY', 'INFEASIBLE'] as const) {
  test(`records ${decision} without a liquidity transaction reference`, async (t) => {
    const h = harness(t)
    const run = await runFor(decision)
    h.operator.begin(run, basis, envelope)
    await h.operator.finish(run)
    assert.equal(h.operator.view(run.id).status, 'recorded')
    assert.deepEqual(
      h.submitted.map(({ kind }) => kind),
      ['decision', 'outcome'],
    )
    const outcome = h.submitted.at(-1)
    assert.ok(outcome?.kind === 'outcome')
    assert.equal('mints' in JSON.parse(outcome.message), false)
  })
}
