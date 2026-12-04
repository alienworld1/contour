import { useEffect, useMemo, useState } from 'react'
import {
  compileRequest,
  compileResult,
  holdValue,
  tokenAmount,
} from '../../../packages/contracts/compile.ts'
import type {
  CompileRequest,
  CompileResult,
  Failure,
  Snapshot,
  Study,
} from '../../../packages/contracts/compile.ts'
import type {
  Blueprint,
  BlueprintUnits,
} from '../../../packages/contracts/blueprint.ts'
import type { Preferences } from '../../../packages/contracts/committee.ts'

export const measure = new Intl.NumberFormat('en', { maximumFractionDigits: 8 })
export const compact = new Intl.NumberFormat('en', {
  notation: 'compact',
  maximumFractionDigits: 2,
})
export const signed = new Intl.NumberFormat('en', {
  maximumFractionDigits: 6,
  signDisplay: 'exceptZero',
})
export const editable = (value: number) =>
  value.toFixed(12).replace(/\.?0+$/, '') || '0'

export const templates = [
  {
    name: 'The Commons',
    description: 'Provide two-sided depth and retain a treasury reserve.',
    reserve: 0.45,
    knots: [0.035, 0.105, 0.27, 0.46],
  },
  {
    name: 'The Staircase',
    description: 'Convert inventory gradually as price rises.',
    reserve: 0.25,
    knots: [0.012, 0.046, 0.225, 0.55],
  },
  {
    name: 'The Anchor',
    description: 'Keep most of the quote balance available to spend.',
    reserve: 0.75,
    knots: [0.016, 0.032, 0.15, 0.24],
  },
] as const

export type Template = (typeof templates)[number]['name'] | 'Manual study'

export function fromTemplate(basis: Snapshot, name: Template): Study {
  if (basis.market === 'concavity' && name === 'The Commons') {
    return {
      ceiling: 3,
      reserve: '0',
      depth: { kind: 'none' },
      checkpoints: [
        {
          id: 'left',
          price: 1750,
          target: '24000',
          pinned: true,
          tolerance: '0',
        },
        {
          id: 'right',
          price: 2500,
          target: '30000',
          pinned: true,
          tolerance: '0',
        },
        {
          id: 'attempt',
          price: 3500,
          target: '39000',
          pinned: false,
          tolerance: '0',
        },
      ],
    }
  }
  const template = templates.find((entry) => entry.name === name)
  const checkpoints = [
    basis.spot - (basis.spot - basis.domain[0]) * (5 / 6),
    basis.spot + (basis.domain[1] - basis.spot) * (5 / 6),
  ].map((price, index) => ({
    id: index === 0 ? 'left' : 'right',
    price: Number(editable(price)),
    target: editable(
      Math.max(
        0,
        holdValue(basis, price) -
          holdValue(basis, basis.spot) * (template?.knots[index] ?? 0),
      ),
    ),
    pinned: false,
    tolerance: '0',
  }))
  const quote = tokenAmount(basis.quote)
  const base = tokenAmount(basis.base)
  const tradeFraction = basis.market === 'example' ? 0.2 : 0.02
  const supportsTrade =
    basis.existing?.some(({ liquidity }) => liquidity > 0) &&
    basis.feePpm !== null
  return {
    reserve: editable(quote * (template?.reserve ?? 0)),
    ceiling: name === 'The Commons' ? 2 : 3,
    checkpoints: template ? checkpoints : [],
    depth:
      name === 'The Commons' && supportsTrade && base > 0 && quote > 0
        ? {
            kind: 'trade',
            direction: 'both',
            baseInput: editable(base * tradeFraction),
            quoteInput: editable(quote * tradeFraction),
            maxMove: Math.min(
              2,
              40 *
                Math.min(
                  1 - basis.domain[0] / basis.spot,
                  basis.domain[1] / basis.spot - 1,
                ),
            ),
          }
        : { kind: 'none' },
  }
}

export type Design = {
  name: Template
  study: Study
  preferences: Preferences
  units?: BlueprintUnits
  source?: Blueprint
}
export type History = {
  past: Design[]
  present: Design
  future: Design[]
  revision: number
  editKey?: string
}
type Action =
  | { type: 'edit'; change: (current: Design) => Design; key?: string }
  | { type: 'reset'; design: Design }
  | { type: 'restore'; history: Pick<History, 'past' | 'present' | 'future'> }
  | { type: 'undo' | 'redo' | 'retry' | 'endEdit' }

export function createHistory(design: Design): History {
  return { present: design, past: [], future: [], revision: 0 }
}

export function historyReducer(state: History, action: Action): History {
  const revision = state.revision + 1
  switch (action.type) {
    case 'edit': {
      const present = action.change(state.present)
      if (present === state.present) return state
      const past =
        action.key && action.key === state.editKey
          ? state.past
          : [...state.past.slice(-49), state.present]
      return { past, present, future: [], revision, editKey: action.key }
    }
    case 'reset':
      return { ...createHistory(action.design), revision }
    case 'restore':
      return { ...action.history, revision }
    case 'undo': {
      const previous = state.past.at(-1)
      return previous
        ? {
            past: state.past.slice(0, -1),
            present: previous,
            future: [state.present, ...state.future],
            revision,
          }
        : state
    }
    case 'redo': {
      const next = state.future[0]
      return next
        ? {
            past: [...state.past, state.present],
            present: next,
            future: state.future.slice(1),
            revision,
          }
        : state
    }
    case 'retry':
      return { ...state, revision }
    case 'endEdit':
      return state.editKey ? { ...state, editKey: undefined } : state
  }
}

export type Compilation = {
  request: CompileRequest
  result?: CompileResult
  failure?: Failure
}

export function useCompilation(
  study: Study,
  revision: number,
  basis: Snapshot,
  dragging: boolean,
) {
  const [responses, setResponses] = useState<{
    response?: Compilation
    before?: Compilation
  }>({})
  const { response, before } = responses
  const request = useMemo(
    () =>
      compileRequest.safeParse({
        ...study,
        schemaVersion: 2,
        revision,
        snapshotId: basis.id,
      }),
    [study, revision, basis.id],
  )

  useEffect(() => {
    if (dragging || !request.success) return
    const controller = new AbortController()
    const accept = (next: Compilation) =>
      setResponses((current) => ({
        response: next,
        before:
          current.response?.result &&
          current.response.request.snapshotId === next.request.snapshotId
            ? current.response
            : current.before,
      }))
    async function compile(submitted: CompileRequest) {
      try {
        const response = await fetch('/api/compile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(submitted),
          signal: AbortSignal.any([
            controller.signal,
            // The free deployment allows up to 10 s for solve and 4.5 s for evaluation.
            AbortSignal.timeout(16_000),
          ]),
        })
        if (controller.signal.aborted) return
        if (response.status === 409) {
          accept({
            request: submitted,
            failure: {
              status: 'unavailable',
              category: 'stale',
              reason: 'Pool snapshot expired. Refresh pool data.',
            },
          })
          return
        }
        if (!response.ok) throw Error('Compile request failed.')
        const result = compileResult.parse(await response.json())
        if (controller.signal.aborted) return
        if (
          result.revision !== submitted.revision ||
          result.snapshotId !== submitted.snapshotId
        )
          return
        accept({ request: submitted, result })
      } catch {
        if (controller.signal.aborted) return
        accept({
          request: submitted,
          failure: {
            status: 'unavailable',
            category: 'solver',
            reason: 'Compiler unavailable. Try compiling again.',
          },
        })
      }
    }
    const timer = setTimeout(() => void compile(request.data), 200)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [request, dragging])
  const active =
    !dragging && request.success && response?.request === request.data
      ? response
      : undefined
  return {
    active,
    before: before?.request.snapshotId === basis.id ? before : undefined,
    previous: response?.request.snapshotId === basis.id ? response : undefined,
    validation: request.success ? undefined : request.error.issues[0]?.message,
  }
}
