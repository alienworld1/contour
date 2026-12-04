import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { agentActivity } from '../contracts/agent.ts'
import type {
  AgentActivity,
  AgentEnvelope,
  RemovalReview,
} from '../contracts/agent.ts'
import type { CommitteeRun } from '../contracts/committee.ts'
import type { Plan, Position, Snapshot } from '../contracts/compile.ts'
import {
  AgentRefusal,
  feeCaps,
  removalMinimum,
} from '../protocol/hedera-agent.ts'
import type { AgentTransaction, HederaAgent } from '../protocol/hedera-agent.ts'
import { evaluateFixedPlan, snapshotExpired } from './compile.ts'
import type { Attempt, openAgentJournal } from './agent-journal.ts'
import {
  checkBinding,
  checkPool,
  checkSpend,
  checkTokens,
  exactRange,
  funds,
  ordered,
  strings,
  totals,
} from './agent-policy.ts'
import { liquidityScale } from '../protocol/math.ts'

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
const positions = (run: Attempt) =>
  run.operations.flatMap(({ step }) => (step.position ? [step.position] : []))
const pending = (run: Attempt) =>
  run.operations.find(({ step }) => step.state === 'submitted')
const published = (run: Attempt, kind: 'decision' | 'outcome') =>
  run.operations.find(({ step }) => step.kind === kind && step.audit)?.step
    .audit
const reason = (error: unknown, fallback: string) =>
  error instanceof AgentRefusal ? error.message : fallback

export function createAgentExecution(
  chain: HederaAgent,
  journal: ReturnType<typeof openAgentJournal>,
) {
  const { identity } = chain
  const save = journal.save
  let active: Attempt | undefined
  const reviews = new Map<string, RemovalReview & { runId: string }>()
  const attempts = () => journal.list(identity.address)

  function get(id: string) {
    const entry = active?.id === id ? active : journal.get(identity.address, id)
    if (!entry) throw new AgentRefusal('Operator run not found.')
    return entry
  }

  function view(entry: Attempt): AgentActivity {
    return agentActivity.parse({
      ...entry,
      busy: active?.id === entry.id,
      quoteSymbol: entry.basis.quote.symbol,
      baseIsToken0: entry.basis.baseIsToken0,
      steps: entry.operations.map(({ step }) => step),
      canRecover:
        Boolean(pending(entry)) ||
        entry.status === 'executing' ||
        entry.status === 'authorized',
      canRetryAudit: Boolean(
        entry.auditIssue &&
        published(entry, 'decision') &&
        !published(entry, 'outcome') &&
        !pending(entry),
      ),
    })
  }

  function begin(run: CommitteeRun, basis: Snapshot, envelope: AgentEnvelope) {
    if (
      active ||
      attempts().some(
        (entry) =>
          pending(entry) ||
          entry.status === 'authorized' ||
          entry.status === 'executing',
      )
    )
      throw new AgentRefusal(
        'Resolve the outstanding operator run before authorizing another.',
      )
    checkBinding(basis, envelope, identity.address, run.request.design)
    const entry: Attempt = {
      id: run.id,
      run,
      basis,
      envelope,
      status: 'authorized',
      revoked: false,
      expires: Date.now() + envelope.minutes * 60_000,
      operations: [],
      next: 0,
    }
    save(entry)
    active = entry
  }

  function authorized(entry: Attempt) {
    if (entry.revoked || Date.now() + 1000 >= entry.expires)
      throw new AgentRefusal('Authorization was revoked or expired.')
  }

  async function lookup(entry: Attempt) {
    const operation = pending(entry)
    if (!operation) return true
    for (let i = 0; i < 8; i++) {
      const actual = await chain
        .reconcile(operation.step, operation.intent)
        .catch(() => undefined)
      if (actual) {
        operation.step = actual
        if (actual.kind === 'mint' && actual.position)
          entry.next = actual.index + 1
        save(entry)
        return true
      }
      if (i < 7) await delay(1400)
    }
    return false
  }

  async function send(
    entry: Attempt,
    intent: AgentTransaction,
    index: number,
    label: string,
    guarded = true,
  ) {
    if (pending(entry))
      throw new AgentRefusal(
        'Check the outstanding transaction before continuing.',
      )
    if (guarded) authorized(entry)
    const prepared = await chain.prepare(intent)
    if (guarded) authorized(entry)
    if ('deadline' in intent && Date.now() + 1000 >= intent.deadline * 1000)
      throw new AgentRefusal('The checked transaction deadline has elapsed.')
    const fee = feeCaps[intent.kind]
    const tx = chain.identify()
    const operation = {
      intent,
      step: {
        kind: intent.kind,
        index,
        label,
        id: tx.id,
        target: prepared.target,
        state: 'submitted' as const,
        fee: String(fee),
        ...(intent.kind === 'mint' ? { protocolFee: intent.protocolFee } : {}),
      },
    }
    entry.operations.push(operation)
    save(entry)
    // Once journaled, any uncertain submission is resolved by ID. The SDK may
    // neither generate another identity nor retry the submission on our behalf.
    await chain.broadcast(prepared, tx.tx, fee).catch(() => undefined)
    if (!(await lookup(entry)))
      throw new AgentRefusal(
        'Transaction confirmation or reconciliation is pending. Check status before any further operation.',
      )
    const settled = entry.operations.at(-1)?.step
    if (!settled || settled.state !== 'confirmed')
      throw new AgentRefusal(
        label +
          ' failed at consensus.' +
          (settled?.failure
            ? ' ' + settled.failure.replaceAll('_', ' ').toLowerCase() + '.'
            : ''),
      )
    return settled
  }

  function selection(entry: Attempt) {
    const { run } = entry
    if (run.status !== 'complete' || !run.decision)
      throw new AgentRefusal(
        'The Committee did not reach a validated decision.',
      )
    const decision = run.decision
    if (decision.kind === 'SELECT') {
      const plan = run.plans.find(({ planId }) => planId === decision.planId)
      if (!plan?.positions.length)
        throw new AgentRefusal('The SELECT has no evaluated executable plan.')
      entry.planned = plan
      entry.planHash = hash(plan)
    }
    entry.decision = decision.kind
    entry.mandateHash = hash(run.request)
    entry.snapshotHash = hash(entry.basis)
    entry.candidatesHash = hash(run.plans.map(hash))
    save(entry)
    return decision.kind
  }

  function decisionMessage(entry: Attempt) {
    return JSON.stringify({
      version: 1,
      type: 'decision',
      run: entry.id,
      mandate: entry.mandateHash,
      snapshot: entry.snapshotHash,
      candidates: entry.candidatesHash,
      decision: entry.decision,
      plan: entry.planHash ?? null,
    })
  }

  function deadline(entry: Attempt) {
    return Math.floor(Math.min(entry.expires, Date.now() + 45_000) / 1000)
  }

  async function validate(entry: Attempt, selected: Plan) {
    authorized(entry)
    const { basis, envelope, run } = entry
    const study = run.request.design
    const [fresh, funding] = await Promise.all([
      chain.snapshot(!basis.baseIsToken0),
      chain.funding(),
    ])
    if (snapshotExpired(fresh))
      throw new AgentRefusal('Refresh the operator snapshot.')
    const minted = positions(entry)
    checkPool(basis, fresh, minted, study)
    const converted = selected.positions.map((position) =>
      exactRange(position, fresh),
    )
    const remaining = converted.slice(entry.next)
    checkTokens(
      envelope,
      selected,
      fresh,
      minted,
      remaining.map((range) => range.maximum),
    )
    const required = totals(remaining.map((range) => range.maximum))
    const approvals: [bigint, bigint] = [
      funding.allowances[0] < required[0] ? required[0] : 0n,
      funding.allowances[1] < required[1] ? required[1] : 0n,
    ]
    const fees = [
      ...(published(entry, 'decision') ? [] : [{ kind: 'decision' as const }]),
      ...(approvals.some(Boolean) ? [{ kind: 'approve' as const }] : []),
      ...remaining.map(() => ({
        kind: 'mint' as const,
        protocolFee: funding.protocolFee,
      })),
      { kind: 'outcome' as const },
    ]
    checkSpend(
      envelope,
      entry.operations.map(({ step }) => step),
      fees,
      funding.gas,
    )
    const balances = funds(fresh)
    const already = totals(
      minted.map((position) => [
        BigInt(position.debits[0]),
        BigInt(position.debits[1]),
      ]),
    )
    const projected = totals(remaining.map((range) => range.minimum))
    const [baseRaw, quoteRaw] = ordered(
      balances[0] + already[0],
      balances[1] + already[1],
      basis.baseIsToken0,
    )
    const [freeBaseRaw, freeQuoteRaw] = ordered(
      balances[0] - projected[0],
      balances[1] - projected[1],
      basis.baseIsToken0,
    )
    if (
      baseRaw.toString() !== basis.base.raw ||
      quoteRaw.toString() !== basis.quote.raw
    )
      throw new AgentRefusal(
        'Token balances changed outside the selected execution. Refresh and reconvene.',
      )
    const actual = converted
      .slice(0, entry.next)
      .map((range, i) => actualRange(range.position, minted[i], basis))
    const evaluated = await evaluateFixedPlan(basis, study, {
      planId: selected.planId,
      continuousError: selected.continuousError,
      positions: [...actual, ...remaining.map(({ position }) => position)],
      freeBaseRaw: freeBaseRaw.toString(),
      freeQuoteRaw: freeQuoteRaw.toString(),
    })
    const limit =
      selected.maxError + Number(run.request.preferences.payoffLatitude)
    if (
      !evaluated.success ||
      evaluated.data.maxError > limit + Math.max(1e-10, limit * 1e-12)
    )
      throw new AgentRefusal(
        'The V2-rounded allocation no longer meets the validated mandate.',
      )
    entry.balances = strings(balances)
    return { remaining, approvals, protocolFee: funding.protocolFee }
  }

  function actualRange(
    position: Position,
    observed: ReturnType<typeof positions>[number] | undefined,
    basis: Snapshot,
  ) {
    if (!observed) throw Error('Missing confirmed position.')
    const [baseRaw, quoteRaw] = ordered(...observed.amounts, basis.baseIsToken0)
    return {
      ...position,
      baseRaw,
      quoteRaw,
      liquidityRaw: observed.liquidity,
      liquidity: Number(observed.liquidity) / liquidityScale(basis),
    }
  }

  async function recordOutcome(entry: Attempt) {
    const decision = published(entry, 'decision')
    if (!decision || published(entry, 'outcome') || pending(entry)) return
    const selected = entry.decision === 'SELECT'
    const mints = entry.operations.flatMap(({ step }) =>
      step.kind === 'mint' && step.position
        ? [{ id: step.id, serial: step.position.serial }]
        : [],
    )
    const outcome = {
      version: 1,
      type: 'outcome',
      run: entry.id,
      status: entry.status,
      decision: {
        sequence: decision.sequence,
        hash: hash(JSON.parse(decisionMessage(entry))),
      },
      ...(selected
        ? {
            mints,
            evidence: hash({
              positions: positions(entry),
              balances: entry.balances,
            }),
          }
        : {}),
    }
    try {
      checkSpend(
        entry.envelope,
        entry.operations
          .filter(({ step }) => step.kind !== 'remove')
          .map(({ step }) => step),
        [{ kind: 'outcome' }],
        await chain.gasBalance(),
      )
      await send(
        entry,
        { kind: 'outcome', message: JSON.stringify(outcome) },
        0,
        'Publish HCS outcome',
        false,
      )
      delete entry.auditIssue
    } catch (error) {
      entry.auditIssue = reason(
        error,
        'Outcome publication unavailable. Retry the HCS record.',
      )
    }
    save(entry)
  }

  async function recordDeployment(entry: Attempt) {
    const minted = positions(entry)
    const basis = entry.basis
    const selected = entry.planned
    if (!selected || !minted.length) return
    const used = totals(
      minted.map(({ debits }) => [BigInt(debits[0]), BigInt(debits[1])]),
    )
    const money = funds(basis)
    const [freeBaseRaw, freeQuoteRaw] = ordered(
      money[0] - used[0],
      money[1] - used[1],
      basis.baseIsToken0,
    )
    const actual = selected.positions
      .slice(0, minted.length)
      .map((position, i) => actualRange(position, minted[i], basis))
    entry.balances = strings([money[0] - used[0], money[1] - used[1]])
    const result = await evaluateFixedPlan(
      basis,
      {
        ...entry.run.request.design,
        checkpoints: [],
        reserve: '0',
        depth: { kind: 'none' },
      },
      {
        planId: selected.planId,
        continuousError: selected.continuousError,
        positions: actual,
        freeBaseRaw: String(freeBaseRaw),
        freeQuoteRaw: String(freeQuoteRaw),
      },
    ).catch(() => undefined)
    if (result?.success) entry.deployed = result.data.curve
    const mismatch = minted.some((position, i) => {
      const plan = selected.positions[i]
      return (
        !plan ||
        position.liquidity !== plan.liquidityRaw ||
        position.amounts.some((amount, j) => amount !== position.debits[j]) ||
        position.debits.some(
          (amount, j) =>
            amount !==
            ordered(plan.baseRaw, plan.quoteRaw, basis.baseIsToken0)[j],
        )
      )
    })
    if (mismatch)
      entry.discrepancy =
        'Confirmed V2 liquidity or token debits differ from the compiled quantities. Compare each position below.'
    save(entry)
  }

  function stopped(entry: Attempt, error: unknown) {
    const minted = positions(entry).length
    entry.status = pending(entry) ? 'unknown' : minted ? 'partial' : 'refused'
    entry.message = reason(
      error,
      'Execution validation is unavailable. Refresh the pool and review the run.',
    )
    save(entry)
  }

  async function execute(entry: Attempt, completing: boolean) {
    try {
      if (completing) {
        if (snapshotExpired(entry.basis))
          throw new AgentRefusal(
            'The Committee snapshot expired. Refresh and reconvene.',
          )
        selection(entry)
      }
      authorized(entry)
      const selected = entry.planned
      await chain.verify()
      if (selected) await chain.verifyAssociations()
      let next = selected && (await validate(entry, selected))
      if (!published(entry, 'decision')) {
        if (!selected)
          checkSpend(
            entry.envelope,
            [],
            [{ kind: 'decision' }, { kind: 'outcome' }],
            await chain.gasBalance(),
          )
        try {
          await send(
            entry,
            { kind: 'decision', message: decisionMessage(entry) },
            0,
            'Publish HCS decision',
          )
        } catch (error) {
          entry.auditIssue = reason(
            error,
            'HCS decision publication failed. Execution stopped before liquidity signing.',
          )
          throw new AgentRefusal(entry.auditIssue)
        }
      }
      entry.status = selected ? 'executing' : 'recorded'
      delete entry.message
      save(entry)
      if (selected && next) {
        next = await validate(entry, selected)
        if (next.approvals.some(Boolean)) {
          await send(
            entry,
            { kind: 'approve', amounts: strings(next.approvals) },
            0,
            'Approve exact V2 token commitments',
          )
          next = await validate(entry, selected)
          if (next.approvals.some(Boolean))
            throw new AgentRefusal(
              'The exact token allowances are unavailable. Check the allowance transaction.',
            )
        }
        while (entry.next < selected.positions.length) {
          const range = next.remaining[0]
          if (!range) throw Error('Missing validated mint range.')
          await send(
            entry,
            {
              kind: 'mint',
              position: range.position,
              maximum: strings(range.maximum),
              minimum: strings(range.minimum),
              protocolFee: String(next.protocolFee),
              deadline: deadline(entry),
            },
            entry.next,
            'Mint range ' + (entry.next + 1),
          )
          if (entry.next < selected.positions.length) {
            next = await validate(entry, selected)
            if (next.approvals.some(Boolean))
              throw new AgentRefusal('The remaining token allowances changed.')
          }
        }
        entry.status = 'reconciled'
        save(entry)
      }
    } catch (error) {
      stopped(entry, error)
    }
    await recordDeployment(entry)
    if (entry.status !== 'unknown') await recordOutcome(entry)
  }

  async function finish(run: CommitteeRun) {
    const entry = active
    if (!entry || entry.id !== run.id) return
    try {
      entry.run = run
      await execute(entry, true)
    } finally {
      active = undefined
    }
  }

  function revoke(id: string) {
    const entry = get(id)
    entry.revoked = true
    save(entry)
    return view(entry)
  }

  function startAction(
    id: string,
    action: 'check' | 'resume' | 'audit' | 'remove',
    reviewId?: string,
  ) {
    if (active)
      throw new AgentRefusal('An operator operation is already in progress.')
    const entry = get(id)
    if (
      action !== 'check' &&
      attempts().some((other) => other.id !== id && pending(other))
    )
      throw new AgentRefusal(
        'Check the outstanding transaction on the other run before signing.',
      )
    const review = reviewId && reviews.get(reviewId)
    if (
      action === 'remove' &&
      (!review ||
        review.runId !== id ||
        review.expires <= Date.now() ||
        attempts().some(pending))
    )
      throw new AgentRefusal(
        'Review the position again and resolve any pending transactions.',
      )
    if (action === 'audit' && !view(entry).canRetryAudit)
      throw new AgentRefusal(
        'There is no failed outcome publication ready to retry.',
      )
    if (
      action === 'resume' &&
      (pending(entry) ||
        published(entry, 'outcome') ||
        !published(entry, 'decision') ||
        !entry.planned ||
        entry.next >= entry.planned.positions.length ||
        entry.operations.some(({ step }) => step.state === 'failed'))
    )
      throw new AgentRefusal(
        'A checked decision with authorized remaining ranges is required.',
      )
    active = entry
    if (review) reviews.delete(review.id)
    void (async () => {
      try {
        if (action === 'audit') await recordOutcome(entry)
        else if (action === 'resume') await execute(entry, false)
        else if (action === 'remove' && review) await remove(entry, review)
        else await recover(entry)
      } catch (error) {
        entry.message = reason(
          error,
          'The operator operation could not be verified. Check status.',
        )
        save(entry)
      } finally {
        active = undefined
      }
    })()
    return view(entry)
  }

  async function recover(entry: Attempt) {
    const operation = pending(entry)
    if (!(await lookup(entry))) {
      if (operation?.step.kind === 'outcome')
        entry.auditIssue = 'HCS outcome confirmation is pending. Check status.'
      else
        entry.message =
          'Confirmation is still pending. Check this transaction before signing again.'
      save(entry)
      return
    }
    if (operation?.step.kind === 'remove') {
      entry.message =
        operation.step.state === 'confirmed'
          ? 'Removal reconciled.'
          : 'Removal failed at consensus.'
    } else if (operation?.step.kind === 'outcome') {
      if (published(entry, 'outcome')) delete entry.auditIssue
      else
        entry.auditIssue =
          'HCS outcome publication failed. Retry the HCS record.'
    } else if (view(entry).canRecover || operation) {
      delete entry.auditIssue
      const total = positions(entry).length
      entry.status = total
        ? total === entry.planned?.positions.length
          ? 'reconciled'
          : 'partial'
        : entry.decision &&
            entry.decision !== 'SELECT' &&
            published(entry, 'decision')
          ? 'recorded'
          : 'refused'
      entry.message =
        total && entry.status !== 'partial'
          ? 'Positions reconciled.'
          : 'Signing stopped. Inspect the verified operations.'
      await recordDeployment(entry)
      // Leave a successfully published, still-authorized SELECT available for
      // explicit recovery. A failed or expired attempt gets a final audit record.
      if (
        entry.status === 'reconciled' ||
        !entry.planned ||
        !published(entry, 'decision') ||
        entry.revoked ||
        entry.expires <= Date.now() ||
        entry.operations.some(({ step }) => step.state === 'failed')
      )
        await recordOutcome(entry)
    }
    save(entry)
  }

  async function reviewRemoval(entry: Attempt, serial: string) {
    if (
      active ||
      attempts().some(pending) ||
      !positions(entry).some((position) => position.serial === serial)
    )
      throw new AgentRefusal(
        'Choose a reconciled position with no outstanding transaction.',
      )
    const [position, basis, gas] = await Promise.all([
      chain.readPosition(serial),
      chain.snapshot(false),
      chain.gasBalance(),
    ])
    if (!position.liquidity)
      throw new AgentRefusal('This position already has zero liquidity.')
    if (gas < feeCaps.remove)
      throw new AgentRefusal(
        'Fund the operator account to cover the removal fee cap.',
      )
    const [a, b] = removalMinimum(basis, position)
    const review = {
      runId: entry.id,
      id: randomUUID(),
      serial,
      liquidity: String(position.liquidity),
      minimum: [String(a), String(b)] as [string, string],
      expires: Date.now() + 45_000,
      fee: String(feeCaps.remove),
    }
    for (const [id, value] of reviews)
      if (value.expires <= Date.now()) reviews.delete(id)
    if (reviews.size >= 12)
      throw new AgentRefusal('Wait for an earlier removal review to expire.')
    reviews.set(review.id, review)
    return review
  }

  async function remove(entry: Attempt, review: RemovalReview) {
    await Promise.all([chain.verify(), chain.verifyAssociations()])
    const [position, basis, gas] = await Promise.all([
      chain.readPosition(review.serial),
      chain.snapshot(false),
      chain.gasBalance(),
    ])
    const current = removalMinimum(basis, position)
    if (
      review.expires <= Date.now() ||
      position.liquidity !== BigInt(review.liquidity) ||
      current.some((amount, i) => amount < BigInt(review.minimum[i] ?? '0')) ||
      gas < BigInt(review.fee)
    )
      throw new AgentRefusal(
        'Position, price or HBAR funding changed. Review removal again.',
      )
    const outcome = await send(
      entry,
      {
        kind: 'remove',
        serial: review.serial,
        liquidity: review.liquidity,
        minimum: review.minimum,
        deadline: Math.floor(review.expires / 1000),
      },
      0,
      'Remove position #' + review.serial,
      false,
    )
    entry.message = outcome.collected
      ? 'Removal reconciled.'
      : 'Check removal status.'
    save(entry)
  }

  return {
    identity,
    begin,
    finish,
    revoke,
    startAction,
    view: (id: string) => view(get(id)),
    list: () =>
      attempts()
        .slice(0, 20)
        .map((entry) => view(active?.id === entry.id ? active : entry)),
    review: (id: string, serial: string) => reviewRemoval(get(id), serial),
    close: () => {
      chain.close()
      journal.close()
    },
  }
}
