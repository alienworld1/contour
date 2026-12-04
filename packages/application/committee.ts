import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { holdValue, tokenAmount } from '../contracts/compile.ts'
import type { Plan, Snapshot } from '../contracts/compile.ts'
import {
  decision,
  evaluateVariant,
  inferredMandate,
  marketMetric,
  roles,
  objective,
} from '../contracts/committee.ts'
import type {
  CommitteeRequest,
  CommitteeRun,
  Decision,
  Proposal,
  Role,
  Variant,
} from '../contracts/committee.ts'
import { compileContour, snapshotExpired } from './compile.ts'
import {
  callTool,
  InvalidModelOutput,
  isTransient,
  providerMessage,
} from './gemini.ts'
import type { Model, Tool } from './gemini.ts'

export const budget = {
  modelRequests: 12,
  variantSolves: 7,
  runtimeMs: 120_000,
}
const roleGoals: Record<Role, string> = {
  CFO: 'Explore payoff fit and spare quote. Explain a compromise in depth or position count.',
  'Market Maker':
    'Explore market depth and capital efficiency. Explain a compromise in payoff fit or free quote.',
}
const text = z.string().trim().min(1).max(240)
const planId = z.string().regex(/^[0-9a-f]{24}$/)
const modelCeiling = z
  .int()
  .min(0)
  .max(3)
  .describe('Maximum number of LP positions, as an integer from zero to three.')
const modelVariant = evaluateVariant.extend({
  ceiling: modelCeiling,
  reserveTarget: evaluateVariant.shape.reserveTarget.describe(
    'Optional soft quote reserve target at least equal to the confirmed minimum reserve.',
  ),
})
const modelDraft = z.strictObject({
  reserve: inferredMandate.shape.reserve.unwrap().optional(),
  checkpoints: inferredMandate.shape.checkpoints.unwrap().min(1).optional(),
  clearCheckpoints: z.literal(true).optional(),
  ceiling: modelCeiling.optional(),
  depth: inferredMandate.shape.depth.unwrap().optional(),
  priority: objective.optional(),
  payoffLatitude: inferredMandate.shape.payoffLatitude.unwrap().optional(),
  unresolved: inferredMandate.shape.unresolved.optional(),
})
const propose = z.strictObject({ planId, objective, rationale: text })
const compare = z.strictObject({ planIds: z.array(planId).min(2).max(4) })
const revise = z.strictObject({
  targetId: planId,
  reason: text,
  variant: modelVariant,
})
const pass = z.strictObject({ reason: text })
const compileTool = {
  name: 'compile_variant',
  description:
    'Evaluate the same mandate with a soft objective, a resolution up to the confirmed maximum, and an optional soft reserveTarget >= confirmed reserve.',
  schema: modelVariant,
}
const compareTool = {
  name: 'compare_plans',
  description: 'Inspect already evaluated plans by ID.',
  schema: compare,
}

function event(
  run: CommitteeRun,
  stage: CommitteeRun['events'][number]['stage'],
  detail: string,
) {
  run.events.push({ stage, detail, at: new Date().toISOString() })
}

export function newRun(
  request: CommitteeRequest,
  basis: Snapshot,
  model: Model,
): CommitteeRun {
  return {
    schemaVersion: 1,
    id: randomUUID(),
    request,
    context: {
      spot: basis.spot,
      base: basis.base.symbol,
      quote: basis.quote.symbol,
      reference: basis.reference,
    },
    model: model.name,
    startedAt: new Date().toISOString(),
    status: 'running',
    events: [],
    plans: [],
    proposals: [],
    challenges: [],
    decision: null,
    message: null,
    usage: { requests: 0, input: 0, output: 0, solves: 0 },
  }
}

function modelContext(basis: Snapshot) {
  return {
    market: basis.market,
    reference: basis.provenance,
    spot: basis.spot,
    priceDomain: basis.domain,
    startingValue: holdValue(basis, basis.spot),
    base: { symbol: basis.base.symbol, amount: tokenAmount(basis.base) },
    quote: { symbol: basis.quote.symbol, amount: tokenAmount(basis.quote) },
    feePpm: basis.feePpm,
  }
}

export async function interpretMandate(
  model: Model,
  basis: Snapshot,
  description: string,
) {
  const result = await callTool(
    model,
    'Interpret the operator description into editable draft fields. Omit any field the description does not mention. ' +
      'Only set clearCheckpoints when the operator explicitly asks to remove every checkpoint. ' +
      'Use unresolved for contradictions, unknown units or ambiguous requirements explicitly requested in the description. ' +
      'Convert written position limits such as "up to two positions" to the ceiling integer 2. ' +
      'Reserve is a quantity in the named quote token, check point targets are absolute quote value, and price is quote per base. ' +
      'Payoff latitude is the allowed quote error improvement margin. Never supply invented thresholds. ' +
      'Use 0 tolerance when a checkpoint is soft; request clarification when a required tolerance is unclear. ' +
      JSON.stringify({ context: modelContext(basis), description }),
    [
      {
        name: 'draft_mandate',
        description: 'Propose draft mandate fields and questions to clarify.',
        schema: modelDraft,
      },
    ],
    AbortSignal.timeout(15_000),
  )
  const proposed = modelDraft.parse(result.args)
  if (proposed.clearCheckpoints && proposed.checkpoints)
    throw new InvalidModelOutput()
  const draft = inferredMandate.parse({
    reserve: proposed.reserve ?? null,
    checkpoints: proposed.clearCheckpoints
      ? []
      : (proposed.checkpoints ?? null),
    ceiling: proposed.ceiling ?? null,
    depth: proposed.depth ?? null,
    priority: proposed.priority ?? null,
    payoffLatitude: proposed.payoffLatitude ?? null,
    unresolved: proposed.unresolved ?? [],
  })
  if (
    draft.checkpoints?.some(
      ({ price }) =>
        price < basis.domain[0] ||
        price > basis.domain[1] ||
        price === basis.spot,
    ) ||
    new Set(draft.checkpoints?.map(({ price }) => price)).size !==
      (draft.checkpoints?.length ?? 0)
  )
    throw new InvalidModelOutput()
  return draft
}

function summarize(plan: Plan, basis: Snapshot) {
  return {
    planId: plan.planId,
    maxCheckpointError: plan.maxError,
    freeQuote: plan.freeQuote,
    positionCount: plan.positions.length,
    marketMetric: marketMetric(plan, basis.spot),
    commitments: plan.positions.map(({ lower, upper, baseRaw, quoteRaw }) => ({
      lower,
      upper,
      baseRaw,
      quoteRaw,
    })),
    bandMinimum: plan.bandMinimum,
    trades: plan.trades.map(({ direction, move, input }) => ({
      direction,
      move,
      input,
    })),
  }
}

const roundoff = (a: number, b: number) =>
  Math.abs(a - b) <= Math.max(1e-10, Math.max(Math.abs(a), Math.abs(b)) * 1e-12)

export function clarification({
  design,
  preferences,
}: CommitteeRequest): Decision | undefined {
  const unresolved = preferences.unresolved[0]
  if (unresolved)
    return {
      kind: 'CLARIFY',
      field: unresolved.field,
      explanation: unresolved.question,
    }
  if (!preferences.priority)
    return {
      kind: 'CLARIFY',
      field: 'priority',
      explanation: 'Choose which objective should lead when plans trade off.',
    }
  if (preferences.priority === 'depth' && design.depth.kind === 'none')
    return {
      kind: 'CLARIFY',
      field: 'depth',
      explanation: 'Specify the trade or liquidity band to prioritize.',
    }
}

export function eligiblePlans(run: CommitteeRun, basis: Snapshot) {
  if (!run.plans.length) return []
  const { preferences, design } = run.request
  const latitude = Number(preferences.payoffLatitude)
  const hold = run.plans.find(
    ({ positions, maxError }) =>
      !positions.length &&
      (maxError <= latitude || roundoff(maxError, latitude)),
  )
  if (hold) return [hold]

  const bestFit = Math.min(...run.plans.map(({ maxError }) => maxError))
  const tolerance = bestFit + latitude
  let candidates = run.plans.filter(
    ({ maxError, positions }) =>
      positions.length > 0 &&
      (maxError <= tolerance || roundoff(maxError, tolerance)),
  )
  if (preferences.priority === 'reserve' || preferences.priority === 'depth') {
    const score =
      preferences.priority === 'reserve'
        ? (p: Plan) => p.freeQuote
        : (p: Plan) =>
            marketMetric(p, basis.spot) *
            (design.depth.kind === 'trade' ? -1 : 1)
    const best = Math.max(...candidates.map(score))
    candidates = candidates.filter((p) => roundoff(score(p), best))
  }
  const positions = Math.min(...candidates.map((p) => p.positions.length))
  const simple = candidates.filter((p) => p.positions.length === positions)
  const bestSimpleFit = Math.min(...simple.map((p) => p.maxError))
  return simple.filter((p) => roundoff(p.maxError, bestSimpleFit))
}

export function checkDecision(
  run: CommitteeRun,
  basis: Snapshot,
  outcome: Decision,
) {
  if (outcome.kind !== 'SELECT' && outcome.kind !== 'HOLD')
    throw new InvalidModelOutput()
  const eligible = eligiblePlans(run, basis).find(
    ({ planId }) => planId === outcome.planId,
  )
  if (
    !eligible ||
    (outcome.kind === 'HOLD') !== (eligible.positions.length === 0)
  )
    throw new InvalidModelOutput()
  // A zero-range plan at a resolution ceiling must still meet payoff latitude to count as HOLD.
  if (
    outcome.kind === 'HOLD' &&
    eligible.maxError > Number(run.request.preferences.payoffLatitude) &&
    !roundoff(eligible.maxError, Number(run.request.preferences.payoffLatitude))
  )
    throw new InvalidModelOutput()
  return outcome
}

export async function deliberate(
  run: CommitteeRun,
  basis: Snapshot,
  model: Model,
  mode: 'committee' | 'single' = 'committee',
) {
  const signal = AbortSignal.timeout(budget.runtimeMs)
  const { design, preferences } = run.request
  let retried = false
  const context = JSON.stringify({
    context: modelContext(basis),
    confirmed: {
      reserve: design.reserve,
      checkpoints: design.checkpoints,
      maxPositions: design.ceiling,
      depth: design.depth,
      ...preferences,
    },
    marketMetric:
      design.depth.kind === 'trade'
        ? 'Largest terminal movement in percent on the specified trades; smaller is better'
        : design.depth.kind === 'band'
          ? 'Minimum added liquidity across the specified band; greater is deeper'
          : 'Added active liquidity at pool price; greater is deeper',
  })
  const cache = new Map<string, ReturnType<typeof compileContour>>()
  let baselineError: number | undefined

  async function ask(prompt: string, tools: Tool[]) {
    async function request() {
      signal.throwIfAborted()
      if (run.usage.requests >= budget.modelRequests)
        throw Error('Model budget exhausted.')
      run.usage.requests++
      return callTool(
        model,
        context + '\n' + prompt,
        tools,
        signal,
        (input, output) => {
          run.usage.input += input
          run.usage.output += output
        },
      )
    }
    try {
      return await request()
    } catch (error) {
      if (retried || !isTransient(error) || signal.aborted) throw error
      retried = true
      await delay(500, undefined, { signal })
      return request()
    }
  }

  function validateVariant(variant: Variant) {
    if (variant.ceiling > design.ceiling) throw new InvalidModelOutput()
    if (
      variant.reserveTarget !== undefined &&
      Number(variant.reserveTarget) < Number(design.reserve)
    )
      throw new InvalidModelOutput()
  }

  async function evaluate(variant: Variant) {
    signal.throwIfAborted()
    validateVariant(variant)
    const reserveOverride = variant.reserveTarget ?? design.reserve
    const cacheKey = variant.objective + ':' + reserveOverride
    const targetDesign =
      reserveOverride === design.reserve
        ? design
        : { ...design, reserve: reserveOverride }
    // All returned resolutions are from one solve; objective + reserveTarget are the cache dimensions.
    let pending = cache.get(cacheKey)
    if (!pending) {
      if (run.usage.solves >= budget.variantSolves + 1)
        throw Error('Variant evaluation budget reached.')
      run.usage.solves++
      pending = compileContour(
        targetDesign,
        basis,
        variant.objective === 'payoff' || baselineError === undefined
          ? undefined
          : {
              preference: {
                objective: variant.objective,
                maxError: baselineError + Number(preferences.payoffLatitude),
              },
            },
      )
      cache.set(cacheKey, pending)
    }
    const result = await pending
    signal.throwIfAborted()
    const selected = result.alternatives[variant.ceiling]
    if (selected.status === 'unavailable') throw Error(selected.reason)
    const plans = result.alternatives
      .slice(0, variant.ceiling + 1)
      .filter((p) => p.status === 'compiled')
    for (const plan of plans)
      if (!run.plans.some(({ planId }) => planId === plan.planId))
        run.plans.push(plan)
    return { selected, plans }
  }

  function options(plans: Plan[]) {
    return JSON.stringify(plans.map((p) => summarize(p, basis)))
  }

  async function explore(role: Role, initial: Plan[]) {
    const seen = new Map(initial.map((p) => [p.planId, p]))
    const steps: string[] = []
    for (let turn = 0; turn < 3; turn++) {
      const tools: Tool[] = [
        {
          name: 'submit_proposal',
          description: 'Submit a proposal from the plans this role evaluated.',
          schema: propose,
        },
      ]
      if (turn < 2) tools.push(compileTool, compareTool)
      const response = await ask(
        `You are ${role}. ${roleGoals[role]} Independently explore variants when useful (you may also test a higher soft reserveTarget). ` +
          (role === 'Market Maker'
            ? 'Use the depth objective to explore a stronger market, then favor evaluated lower movement or greater liquidity. '
            : 'Explore the reserve objective (optionally raising reserveTarget), then favor evaluated payoff fit and uncommitted quote. ') +
          `The maximum ceiling is ${design.ceiling}. Use an integer between zero and that ceiling. ` +
          'Choose the best plan for your role from the evaluated IDs and explain a measured compromise citing exact returned metrics. ' +
          options([...seen.values()]) +
          '\nPrevious tool results: ' +
          steps.join('; '),
        tools,
      )
      if (response.name === 'submit_proposal') {
        const proposal = propose.parse(response.args)
        if (!seen.has(proposal.planId)) throw new InvalidModelOutput()
        const original: Proposal = { role, version: 1, ...proposal }
        run.proposals.push(original)
        event(run, 'Proposals', role + ' submitted an evaluated proposal.')
        return original
      }
      if (response.name === 'compare_plans') {
        const ids = compare.parse(response.args).planIds
        if (ids.some((id) => !seen.has(id))) throw new InvalidModelOutput()
        steps.push('Compared ' + ids.join(', '))
        continue
      }
      const variant = evaluateVariant.parse(response.args)
      const result = await evaluate(variant)
      for (const plan of result.plans) seen.set(plan.planId, plan)
      steps.push(
        JSON.stringify({
          variant,
          result:
            result.selected.status === 'compiled'
              ? summarize(result.selected, basis)
              : result.selected,
        }),
      )
      event(
        run,
        'Exploring',
        role + ' evaluated a ' + variant.objective + ' variant.',
      )
    }
    throw new InvalidModelOutput()
  }

  async function challenge(reviewer: Proposal, target: Proposal) {
    const response = await ask(
      `You are ${reviewer.role}. Review the two actual proposals below. ` +
        'Challenge a specific measured deficiency in the other proposal and request one alternative that could improve it. ' +
        'Your own proposal is one candidate for the requested revision when it improves a relevant metric. Use agree if there is no material weakness. ' +
        `Use a resolution ceiling from zero to ${design.ceiling}. ` +
        JSON.stringify({ reviewer, target }) +
        '\nMetrics: ' +
        options(
          run.plans.filter(({ planId }) =>
            [reviewer.planId, target.planId].includes(planId),
          ),
        ),
      [
        {
          name: 'request_revision',
          description:
            'Request one compiler-backed revision of the other proposal.',
          schema: revise,
        },
        {
          name: 'agree',
          description: 'Record no material challenge.',
          schema: pass,
        },
      ],
    )
    if (response.name === 'agree') {
      event(
        run,
        'Challenge / revision',
        reviewer.role + ' raised no challenge.',
      )
      return
    }
    const requested = revise.parse(response.args)
    if (requested.targetId !== target.planId) throw new InvalidModelOutput()
    const variant = evaluateVariant.parse(requested.variant)
    validateVariant(variant)
    run.challenges.push({
      role: reviewer.role,
      targetId: requested.targetId,
      reason: requested.reason,
      revision: variant,
    })
    event(run, 'Challenge / revision', reviewer.role + ' requested a revision.')
    const { selected } = await evaluate(variant)
    if (selected.status === 'compiled' && selected.planId !== target.planId) {
      const original = run.plans.find((p) => p.planId === target.planId)
      const revisionNote = original
        ? `Revised on ${reviewer.role} challenge: fit error ${original.maxError.toPrecision(4)} → ${selected.maxError.toPrecision(4)} ${basis.quote.symbol}, free quote ${original.freeQuote.toPrecision(4)} → ${selected.freeQuote.toPrecision(4)}, market metric ${marketMetric(original, basis.spot).toPrecision(4)} → ${marketMetric(selected, basis.spot).toPrecision(4)}.`
        : `Revised on ${reviewer.role} challenge: ${requested.reason}`
      run.proposals.push({
        role: target.role,
        version: 2,
        planId: selected.planId,
        objective: requested.variant.objective,
        rationale: revisionNote.slice(0, 240),
        respondsTo: reviewer.role,
      })
      event(run, 'Challenge / revision', target.role + ' revision evaluated.')
    } else {
      event(
        run,
        'Challenge / revision',
        selected.status === 'compiled'
          ? 'The revision returned the same allocation.'
          : selected.reason,
      )
    }
  }

  try {
    if (snapshotExpired(basis) || basis.id !== design.snapshotId)
      throw Error('Pool snapshot expired. Refresh pool data and reconvene.')
    event(run, 'Briefed', 'Confirmed mandate and snapshot frozen.')
    const needsClarification = clarification(run.request)
    if (needsClarification) {
      run.decision = needsClarification
      event(run, 'Decision', 'Operator clarification required.')
    } else {
      event(run, 'Exploring', 'Evaluating the deterministic baseline.')
      const initial = await evaluate({
        objective: 'payoff',
        ceiling: design.ceiling,
      })
      if (initial.selected.status === 'infeasible') {
        run.decision = {
          kind: 'INFEASIBLE',
          explanation: initial.selected.reason.slice(0, 240),
        }
        event(run, 'Decision', 'The compiler reported a binding constraint.')
      } else if (initial.selected.status === 'compiled') {
        baselineError = initial.selected.maxError
        // Independent roles finish their current turn even if the other role fails.
        if (mode === 'committee') {
          const [cfo, maker] = await Promise.allSettled(
            roles.map((role) => explore(role, initial.plans)),
          )
          if (cfo.status === 'rejected') throw cfo.reason
          if (maker.status === 'rejected') throw maker.reason
          if (cfo.value.planId === maker.value.planId) {
            event(
              run,
              'Challenge / revision',
              'Both roles chose the same allocation.',
            )
          } else {
            const revisions = await Promise.allSettled([
              challenge(cfo.value, maker.value),
              challenge(maker.value, cfo.value),
            ])
            const failed = revisions.find(
              (result) => result.status === 'rejected',
            )
            if (failed?.status === 'rejected') throw failed.reason
          }
        } else {
          await explore(
            preferences.priority === 'depth' ? 'Market Maker' : 'CFO',
            initial.plans,
          )
        }

        for (let turn = 0; turn < 2; turn++) {
          let eligible = eligiblePlans(run, basis)
          const hold = eligible.some(
            (p) =>
              !p.positions.length &&
              (p.maxError <= Number(preferences.payoffLatitude) ||
                roundoff(p.maxError, Number(preferences.payoffLatitude))),
          )
          if (!hold) eligible = eligible.filter((p) => p.positions.length)
          if (!eligible.length) {
            run.decision = {
              kind: 'CLARIFY',
              field: 'payoffLatitude',
              explanation:
                'The only feasible allocation adds no positions, and its payoff misses the allowed latitude. Confirm the payoff latitude or revise the checkpoints.',
            }
            event(run, 'Decision', 'Operator clarification required.')
            break
          }
          const tools: Tool[] = [
            {
              name: hold ? 'hold_allocation' : 'select_plan',
              description:
                'Decide using one of the eligible evaluated plan IDs and give a short explanation of the trade-off.',
              schema: z.strictObject({ planId, explanation: text }),
            },
          ]
          if (turn === 0 && mode === 'committee' && !hold)
            tools.push(compileTool, compareTool)
          const response = await ask(
            `You are ${mode === 'committee' ? 'the Chair' : 'the single advisor'}. Follow the confirmed priority and payoff latitude. ` +
              'A validated unchanged allocation is preferred when it already meets the mandate. ' +
              JSON.stringify({
                eligible: eligible.map((p) => p.planId),
                proposals: run.proposals,
                challenges: run.challenges,
              }) +
              '\nEvaluated metrics: ' +
              options(run.plans),
            tools,
          )
          if (response.name === 'compile_variant') {
            const variant = evaluateVariant.parse(response.args)
            await evaluate(variant)
            event(run, 'Decision', 'Chair evaluated a final variant.')
            continue
          }
          if (response.name === 'compare_plans') {
            if (
              compare
                .parse(response.args)
                .planIds.some((id) => !run.plans.some((p) => p.planId === id))
            )
              throw new InvalidModelOutput()
            continue
          }
          const result = decision.parse({
            ...z
              .strictObject({ planId, explanation: text })
              .parse(response.args),
            kind: hold ? 'HOLD' : 'SELECT',
          })
          event(run, 'Decision', 'Model returned an evaluated plan reference.')
          run.decision = checkDecision(run, basis, result)
          break
        }
      }
    }
    signal.throwIfAborted()
    if (!run.decision) throw Error('No complete decision.')
    if (snapshotExpired(basis))
      throw Error('Pool snapshot expired. Refresh pool data and reconvene.')
    if (run.decision.kind === 'SELECT' || run.decision.kind === 'HOLD')
      event(
        run,
        'Revalidation',
        'Plan reference, mandate priorities, and snapshot age checked.',
      )
    event(run, 'Outcome', run.decision.kind)
    run.status = 'complete'
  } catch (error) {
    run.decision = null
    run.status = 'interrupted'
    run.message = signal.aborted
      ? 'Committee timed out. Completed evaluations are available.'
      : error instanceof Error && /^Pool snapshot expired/.test(error.message)
        ? error.message
        : providerMessage(error)
    event(run, 'Outcome', run.message)
  }
  return run
}
