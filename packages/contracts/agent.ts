import { z } from 'zod'
import type { Address } from 'viem'
import { plan } from './compile.ts'

export const hederaId = z.string().regex(/^0\.0\.[1-9]\d{0,17}$/)
export const evmAddress = z.custom<Address>(
  (value) => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value),
)
const units = z.string().regex(/^(0|[1-9]\d{0,17})$/)
const pair = z.tuple([units, units])
export const agentEnvelope = z.strictObject({
  recipient: evmAddress,
  maxTokens: pair,
  minQuote: units,
  gasBuffer: units,
  maxFees: units,
  maxTransactions: z.int().min(2).max(8),
  maxPositions: z.int().min(1).max(3),
  minutes: z.int().min(1).max(15),
})
export type AgentEnvelope = z.infer<typeof agentEnvelope>

export const agentInfo = z.object({
  account: hederaId,
  address: evmAddress,
  topic: hederaId,
})
export type AgentInfo = z.infer<typeof agentInfo>
export const agentPosition = z.object({
  serial: units,
  owner: hederaId,
  ticks: z.tuple([z.int(), z.int()]),
  liquidity: units,
  amounts: pair,
  debits: pair,
})
export type AgentPosition = z.infer<typeof agentPosition>
const auditMessage = z.object({
  topic: hederaId,
  sequence: z.string().regex(/^[1-9]\d*$/),
  timestamp: z.string().regex(/^\d+\.\d{9}$/),
})
export type AuditMessage = z.infer<typeof auditMessage>
export const agentStep = z.object({
  kind: z.enum(['decision', 'approve', 'mint', 'outcome', 'remove']),
  index: z.int().nonnegative(),
  target: z.string(),
  label: z.string(),
  id: z.string().regex(/^0\.0\.\d+-\d+-\d{9}$/),
  state: z.enum(['submitted', 'confirmed', 'failed']),
  fee: units.optional(),
  observedFee: units.optional(),
  failure: z
    .string()
    .regex(/^[A-Z0-9_]{1,80}$/)
    .optional(),
  protocolFee: units.optional(),
  position: agentPosition.optional(),
  audit: auditMessage.optional(),
  collected: pair.optional(),
})
export type AgentStep = z.infer<typeof agentStep>

export const agentActivity = z.object({
  id: z.uuid(),
  status: z.enum([
    'authorized',
    'executing',
    'refused',
    'unknown',
    'partial',
    'reconciled',
    'recorded',
  ]),
  message: z.string().optional(),
  auditIssue: z.string().optional(),
  busy: z.boolean(),
  revoked: z.boolean(),
  envelope: agentEnvelope.optional(),
  expires: z.number(),
  decision: z.enum(['SELECT', 'HOLD', 'CLARIFY', 'INFEASIBLE']).optional(),
  mandateHash: z.string().optional(),
  snapshotHash: z.string().optional(),
  candidatesHash: z.string().optional(),
  planHash: z.string().optional(),
  steps: z.array(agentStep),
  planned: plan.optional(),
  quoteSymbol: z.string().optional(),
  baseIsToken0: z.boolean().optional(),
  balances: pair.optional(),
  deployed: plan.shape.curve.optional(),
  discrepancy: z.string().optional(),
  canRetryAudit: z.boolean(),
  canRecover: z.boolean(),
})
export type AgentActivity = z.infer<typeof agentActivity>

export const removalReview = z.object({
  id: z.uuid(),
  serial: units,
  liquidity: units,
  minimum: pair,
  fee: units,
  expires: z.number(),
})
export type RemovalReview = z.infer<typeof removalReview>
