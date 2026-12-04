import { z } from 'zod'
import {
  concavity,
  example,
  marketId,
  snapshot,
  study,
} from '../../../packages/contracts/compile.ts'
import type { Snapshot } from '../../../packages/contracts/compile.ts'
import {
  blueprint,
  blueprintName,
  blueprintUnits,
} from '../../../packages/contracts/blueprint.ts'
import { mandatePreferences } from '../../../packages/contracts/committee.ts'

// Keep unfinished fields and undo/redo locally, even when they cannot compile.
const draftAmount = z.string().max(34)
const draft = study.extend({
  reserve: draftAmount,
  checkpoints: z
    .array(
      study.shape.checkpoints.element.extend({
        price: z.number(),
        target: draftAmount,
        tolerance: draftAmount,
      }),
    )
    .max(12),
  depth: z.discriminatedUnion('kind', [
    study.shape.depth.options[0],
    study.shape.depth.options[1].extend({
      baseInput: draftAmount,
      quoteInput: draftAmount,
      maxMove: z.number(),
    }),
    study.shape.depth.options[2].extend({
      lower: z.number(),
      upper: z.number(),
      minimum: z.number(),
    }),
  ]),
})
const design = z.object({
  name: blueprintName,
  study: draft,
  preferences: mandatePreferences.extend({ payoffLatitude: draftAmount }),
  units: blueprintUnits.optional(),
  source: blueprint.optional(),
})
export const contextChoice = z.strictObject({
  market: marketId,
  invert: z.boolean(),
  address: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/)
    .optional(),
})
const savedStudy = z.strictObject({
  version: z.literal(1),
  context: contextChoice,
  selected: z.string().max(32),
  history: z.strictObject({
    present: design,
    past: z.array(design).max(50),
    future: z.array(design).max(50),
  }),
})
export type ContextChoice = z.infer<typeof contextChoice>
export type SavedStudy = z.infer<typeof savedStudy>

export function choiceFor(basis: Snapshot): ContextChoice {
  return {
    market: basis.market,
    invert: basis.base.symbol === 'USDC' || basis.base.symbol === 'SAUCE',
    address: basis.account ?? undefined,
  }
}

export async function readBasis(choice: ContextChoice, signal?: AbortSignal) {
  const { market, address, invert } = contextChoice.parse(choice)
  if (market === 'example' || market === 'concavity')
    return market === 'example' ? example : concavity
  const query = new URLSearchParams({ market, invert: String(invert) })
  if (address) query.set('address', address)
  const timeout = AbortSignal.timeout(23_000)
  const response = await fetch('/api/snapshot?' + query, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok)
    throw Error(
      response.status === 400
        ? 'Enter a valid EVM address.'
        : 'Pool data unavailable. Retry.',
    )
  return snapshot.parse(await response.json())
}

function openStudies() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('contour-study', 1)
    request.onupgradeneeded = () =>
      request.result.createObjectStore('workspace')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(Error('Local study storage is busy.'))
  })
}

export async function loadStudy() {
  const database = await openStudies()
  try {
    const saved = await new Promise<unknown>((resolve, reject) => {
      const request = database
        .transaction('workspace')
        .objectStore('workspace')
        .get('active')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    return savedStudy.safeParse(saved).data
  } finally {
    database.close()
  }
}

export async function saveStudy(saved: SavedStudy) {
  const database = await openStudies()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('workspace', 'readwrite')
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
      transaction.objectStore('workspace').put(saved, 'active')
    })
  } finally {
    database.close()
  }
}
