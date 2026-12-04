import { isAddress } from 'viem'
import { z } from 'zod'
import { plan, snapshot, study, tickRange } from './compile.ts'

export const walletAddress = z.custom<`0x${string}`>(
  (value) => typeof value === 'string' && isAddress(value),
)
export const txHash = z.custom<`0x${string}`>(
  (value) => typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value),
)
const calldata = z.custom<`0x${string}`>(
  (value) =>
    typeof value === 'string' && /^0x(?:[\da-f]{2}){4,2048}$/i.test(value),
)
export const raw = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
const signedRaw = z.string().regex(/^-?(0|[1-9][0-9]{0,77})$/)
const tokenId = raw.refine(
  (value) => BigInt(value) > 0n && BigInt(value) < 1n << 256n,
)
const pair = z.tuple([raw, raw])
const step = z.object({
  kind: z.enum(['token', 'permit', 'mint', 'remove']),
  to: walletAddress,
  label: z.string(),
  amounts: pair,
})
const call = step.extend({
  data: calldata,
  gas: raw,
  gasPrice: raw,
  nonce: z.int().nonnegative(),
})
export const prepareWallet = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('mint'),
    account: walletAddress,
    snapshotId: z.uuid(),
    planId: z.string().regex(/^[\da-f]{24}$/),
  }),
  z.strictObject({
    kind: z.literal('remove'),
    account: walletAddress,
    ids: z
      .array(tokenId)
      .min(1)
      .max(3)
      .refine((ids) => new Set(ids).size === ids.length),
  }),
])
export const reviewedPosition = z.object({
  id: tokenId.optional(),
  ticks: tickRange,
  liquidity: raw,
  amounts: pair,
  limits: pair,
})
export const walletReview = z.object({
  fingerprint: txHash,
  account: walletAddress,
  block: raw,
  observedAt: z.iso.datetime(),
  sqrt: raw,
  spot: z.number().positive(),
  fee: z.int(),
  balances: pair,
  gasBalance: raw,
  quote: z
    .object({ input: raw, output: raw, zeroForOne: z.boolean() })
    .nullable(),
  positions: z.array(reviewedPosition).min(1).max(3),
  steps: z.array(step).min(1).max(5),
  next: call,
  expiresAt: z.int(),
})
export const confirmedPosition = z.object({
  id: tokenId,
  owner: walletAddress,
  ticks: tickRange,
  liquidity: raw,
  amounts: pair,
  prices: z.tuple([z.number().positive(), z.number().positive()]),
})
export const confirmedWallet = z.object({
  block: raw,
  sqrt: raw,
  feePaid: raw,
  positions: z.array(confirmedPosition).max(3),
  burned: z.array(tokenId).max(3),
  deltas: z.tuple([signedRaw, signedRaw]),
  balances: pair,
  curve: z
    .array(
      z.object({
        price: z.number().positive(),
        value: z.number().nonnegative(),
      }),
    )
    .max(140),
})
export const submittedCall = call.pick({
  kind: true,
  to: true,
  data: true,
  nonce: true,
})
export const walletReceiptRequest = z.strictObject({
  account: walletAddress,
  hash: txHash,
  call: submittedCall,
})
export const walletReceipt = z.discriminatedUnion('status', [
  z.object({ status: z.enum(['pending', 'confirmed', 'failed', 'replaced']) }),
  z.object({ status: z.literal('reconciled'), result: confirmedWallet }),
])
export const walletAttempt = z.object({
  id: z.uuid(),
  account: walletAddress,
  planId: z.string().optional(),
  removalIds: z.array(tokenId).max(3).optional(),
  design: z
    .object({ basis: snapshot, study, plan, name: z.string() })
    .optional(),
  review: walletReview,
  startedAt: z.number(),
  hash: txHash.optional(),
  recoveryHash: txHash.optional(),
  status: z.enum([
    'awaiting',
    'submitted',
    'unknown',
    'rejected',
    'failed',
    'replaced',
    'confirmed',
    'reconciled',
  ]),
  result: confirmedWallet.optional(),
})
export type WalletRequest = z.infer<typeof prepareWallet>
export type WalletReview = z.infer<typeof walletReview>
export type WalletAttempt = z.infer<typeof walletAttempt>
export type WalletReceiptRequest = z.infer<typeof walletReceiptRequest>
export type ConfirmedWallet = z.infer<typeof confirmedWallet>
export type ReviewedPosition = z.infer<typeof reviewedPosition>
