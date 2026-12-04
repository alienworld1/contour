import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import type { AgentEnvelope } from '../../../packages/contracts/agent.ts'
import {
  committeeRun,
  inferredMandate,
} from '../../../packages/contracts/committee.ts'
import type {
  CommitteeRequest,
  CommitteeRun,
  InferredMandate,
} from '../../../packages/contracts/committee.ts'

const committeeStatus = z.object({
  enabled: z.boolean(),
  accessCode: z.boolean(),
})
const failure = z.object({ message: z.string() })

async function request<T>(
  path: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  payload?: object,
  code?: string,
  operatorCode?: string,
) {
  const response = await fetch(path, {
    signal,
    ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}),
    headers: {
      ...(payload ? { 'Content-Type': 'application/json' } : {}),
      ...(code ? { 'x-contour-access': code } : {}),
      ...(operatorCode ? { 'x-contour-operator': operatorCode } : {}),
    },
  })
  const json: unknown = await response.json()
  if (!response.ok) {
    const error = failure.safeParse(json)
    throw Error(
      error.success ? error.data.message : 'Committee request failed. Retry.',
    )
  }
  return schema.parse(json)
}

export function useCommittee(open: boolean) {
  const [availability, setAvailability] =
    useState<z.infer<typeof committeeStatus>>()
  const [operatorAccess, setOperatorAccess] = useState('')
  const [entry, setEntry] = useState<CommitteeRun>()
  const [draft, setDraft] = useState<{
    snapshotId: string
    revision: number
    value: InferredMandate
  }>()
  const [task, setTask] = useState<'parse' | 'convene'>()
  const [message, setMessage] = useState('')
  const [code, setCode] = useState('')
  const [pollRetry, setPollRetry] = useState(0)
  const [pollMessage, setPollMessage] = useState('')
  const pending = useRef<AbortController>(null)
  const id = entry?.status === 'running' ? entry.id : undefined

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    void request('/api/committee/status', committeeStatus, controller.signal)
      .then(setAvailability)
      .catch(() => {
        if (!controller.signal.aborted)
          setAvailability({ enabled: false, accessCode: false })
      })
    return () => controller.abort()
  }, [open])

  useEffect(() => () => pending.current?.abort(), [])

  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let failures = 0
    async function poll() {
      try {
        const result = await request(
          '/api/committee/' + id,
          committeeRun,
          AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
          undefined,
          undefined,
          operatorAccess,
        )
        if (controller.signal.aborted) return
        failures = 0
        setEntry((current) => (current?.id === result.id ? result : current))
        setPollMessage('')
        if (result.status === 'running')
          timer = setTimeout(() => void poll(), 1500)
      } catch (error) {
        if (controller.signal.aborted) return
        failures++
        const message =
          error instanceof Error ? error.message : 'Committee updates paused.'
        if (/run expired/i.test(message)) {
          setEntry((current) =>
            current && current.id === id
              ? {
                  ...current,
                  status: 'interrupted',
                  decision: null,
                  message,
                }
              : current,
          )
        } else if (failures < 3) timer = setTimeout(() => void poll(), 2500)
        else setPollMessage(message)
      }
    }
    timer = setTimeout(() => void poll(), 600)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [id, pollRetry, operatorAccess])

  async function submit(
    kind: 'parse' | 'convene',
    operation: (signal: AbortSignal) => Promise<void>,
  ) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setTask(kind)
    setMessage('')
    try {
      await operation(
        AbortSignal.any([controller.signal, AbortSignal.timeout(22_000)]),
      )
    } catch (error) {
      if (!controller.signal.aborted)
        setMessage(
          error instanceof Error
            ? error.message
            : 'Committee request failed. Retry.',
        )
    } finally {
      pending.current = null
      if (!controller.signal.aborted) setTask(undefined)
    }
  }

  function interpret(
    description: string,
    snapshotId: string,
    revision: number,
  ) {
    return submit('parse', async (signal) => {
      const value = await request(
        '/api/mandate/parse',
        inferredMandate,
        signal,
        { description, snapshotId },
        code,
      )
      setDraft({ snapshotId, revision, value })
    })
  }

  function convene(
    confirmed: CommitteeRequest,
    authorized?: { envelope: AgentEnvelope; code: string },
  ) {
    return submit('convene', async (signal) => {
      const run = await request(
        '/api/committee',
        committeeRun,
        signal,
        authorized
          ? { ...confirmed, authorization: authorized.envelope }
          : confirmed,
        code,
        authorized?.code,
      )
      setOperatorAccess(authorized?.code ?? '')
      setPollMessage('')
      setEntry(run)
    })
  }

  return {
    availability,
    entry,
    task,
    message,
    code,
    setCode,
    draft,
    setDraft,
    interpret,
    convene,
    pollingPaused: pollMessage,
    retryPolling: () => {
      setPollMessage('')
      setPollRetry((value) => value + 1)
    },
  }
}
