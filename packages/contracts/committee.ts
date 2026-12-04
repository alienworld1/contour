import { z } from 'zod'
import {
  amount,
  compileRequest,
  depthRequirement,
  plan,
  study,
} from './compile.ts'

export const objectives = ['payoff', 'reserve', 'depth'] as const
export const objective = z.enum(objectives)
export const objectiveLabels = {
  payoff: 'Payoff fit',
  reserve: 'Quote reserve',
  depth: 'Market depth',
}
export const mandateFields = z.enum([
  'checkpoints',
  'reserve',
  'ceiling',
  'depth',
  'priority',
  'payoffLatitude',
])
const note = z.string().trim().min(1).max(240)
export const ambiguity = z.strictObject({
  field: mandateFields,
  question: note,
})
export const mandatePreferences = z.strictObject({
  priority: objective.nullable(),
  payoffLatitude: amount,
  unresolved: z.array(ambiguity).max(6),
})
export const committeeRequest = z.strictObject({
  schemaVersion: z.literal(1),
  design: compileRequest,
  preferences: mandatePreferences,
})
export type CommitteeRequest = z.infer<typeof committeeRequest>
export type Preferences = z.infer<typeof mandatePreferences>

export const parseMandateRequest = z.strictObject({
  description: z.string().trim().min(8).max(1200),
  snapshotId: compileRequest.shape.snapshotId,
})
export const inferredMandate = z.strictObject({
  reserve: amount.nullable(),
  checkpoints: z
    .array(study.shape.checkpoints.element.omit({ id: true }))
    .max(12)
    .nullable(),
  ceiling: study.shape.ceiling.nullable(),
  depth: depthRequirement.nullable(),
  priority: objective.nullable(),
  payoffLatitude: amount.nullable(),
  unresolved: z.array(ambiguity).max(6),
})
export type InferredMandate = z.infer<typeof inferredMandate>
export const evaluateVariant = z.strictObject({
  objective,
  ceiling: study.shape.ceiling,
  reserveTarget: amount.optional(),
})
export type Variant = z.infer<typeof evaluateVariant>
const id = z.string().regex(/^[0-9a-f]{24}$/)
export const decision = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('SELECT'), planId: id, explanation: note }),
  z.strictObject({ kind: z.literal('HOLD'), planId: id, explanation: note }),
  z.strictObject({
    kind: z.literal('CLARIFY'),
    field: mandateFields,
    explanation: note,
  }),
  z.strictObject({ kind: z.literal('INFEASIBLE'), explanation: note }),
])
export type Decision = z.infer<typeof decision>
export const roles = ['CFO', 'Market Maker'] as const
export type Role = (typeof roles)[number]
export const labels = {
  SELECT: 'Plan selected',
  HOLD: 'Keep the current allocation',
  CLARIFY: 'One requirement needs clarification',
  INFEASIBLE: 'No supported allocation meets these requirements',
}

const proposal = z.object({
  role: z.enum(roles),
  version: z.union([z.literal(1), z.literal(2)]),
  planId: id,
  objective,
  rationale: note,
  respondsTo: z.enum(roles).optional(),
})
export type Proposal = z.infer<typeof proposal>
const challenge = z.object({
  role: z.enum(roles),
  targetId: id,
  reason: note,
  revision: evaluateVariant,
})
export const runStages = [
  'Briefed',
  'Exploring',
  'Proposals',
  'Challenge / revision',
  'Decision',
  'Revalidation',
  'Outcome',
] as const
export const committeeRun = z.object({
  schemaVersion: z.literal(1),
  id: z.uuid(),
  model: z.string(),
  startedAt: z.iso.datetime(),
  request: committeeRequest,
  context: z.object({
    spot: z.number().positive(),
    base: z.string(),
    quote: z.string(),
    reference: z.string(),
  }),
  status: z.enum(['running', 'interrupted', 'complete']),
  events: z.array(
    z.object({
      stage: z.enum(runStages),
      detail: z.string(),
      at: z.iso.datetime(),
    }),
  ),
  plans: z.array(plan).max(36),
  proposals: z.array(proposal).max(4),
  challenges: z.array(challenge).max(2),
  decision: decision.nullable(),
  message: z.string().nullable(),
  usage: z.object({
    requests: z.int(),
    input: z.int(),
    output: z.int(),
    solves: z.int(),
  }),
})
export type CommitteeRun = z.infer<typeof committeeRun>

export function marketMetric(allocation: z.infer<typeof plan>, spot: number) {
  if (allocation.trades.length)
    return Math.max(...allocation.trades.map(({ move }) => move))
  if (allocation.bandMinimum !== null) return allocation.bandMinimum
  return (
    allocation.proposed.find(
      ({ lower, upper }) => lower <= spot && spot < upper,
    )?.liquidity ?? 0
  )
}
