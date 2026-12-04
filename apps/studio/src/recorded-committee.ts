import { z } from 'zod'
import { snapshot } from '../../../packages/contracts/compile.ts'
import { committeeRun } from '../../../packages/contracts/committee.ts'

const mintEvidence = z.object({
  serial: z.string(),
  txId: z.string(),
  hashscanUrl: z.string(),
})

const hederaReceipt = z.object({
  topicId: z.string(),
  decisionSequence: z.number(),
  outcomeSequence: z.number(),
  decisionHashSha256: z.string(),
  outcomeHashSha256: z.string(),
  mints: z.array(mintEvidence),
  decisionUrl: z.string(),
  outcomeUrl: z.string(),
  topicUrl: z.string(),
})

export const recordedSession = z.object({
  id: z.string(),
  title: z.string(),
  badge: z.string(),
  summary: z.string(),
  basis: snapshot,
  run: committeeRun,
  hederaReceipt: hederaReceipt.optional(),
})

const recordedArchive = z.object({
  version: z.literal(1),
  sessions: z.array(recordedSession),
})

export type RecordedSession = z.infer<typeof recordedSession>
export type HederaReceiptEvidence = z.infer<typeof hederaReceipt>

let cached: Promise<RecordedSession[]> | undefined

export function loadRecordedSessions(): Promise<RecordedSession[]> {
  if (!cached) {
    cached = fetch('/evidence/recorded-sessions-v1.json')
      .then((res) => {
        if (!res.ok) throw Error('Recorded sessions unavailable.')
        return res.json()
      })
      .then((json) => recordedArchive.parse(json).sessions)
      .catch((err) => {
        cached = undefined
        throw err
      })
  }
  return cached
}
