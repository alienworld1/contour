import { useEffect, useRef, useState } from 'react'
import { formatUnits, parseUnits } from 'viem'
import { z } from 'zod'
import {
  agentActivity,
  agentEnvelope,
  agentInfo,
  removalReview,
} from '../../../packages/contracts/agent.ts'
import type {
  AgentActivity,
  AgentEnvelope,
  AgentInfo,
  RemovalReview,
} from '../../../packages/contracts/agent.ts'
import { tokenAmount } from '../../../packages/contracts/compile.ts'
import type { Plan, Snapshot } from '../../../packages/contracts/compile.ts'
import { PrincipalComparison } from './wallet.tsx'
import { CheckIcon, ExternalLinkIcon } from './icons.tsx'

const availability = z.object({ enabled: z.boolean() })
const list = z.array(agentActivity)
const links = 'https://hashscan.io/testnet/'
const status: Record<AgentActivity['status'], string> = {
  authorized: 'Authorized',
  executing: 'Executing',
  refused: 'Execution stopped',
  unknown: 'Confirmation pending',
  partial: 'Partial execution',
  reconciled: 'Positions reconciled',
  recorded: 'Decision recorded',
}

async function api<T>(
  path: string,
  schema: z.ZodType<T>,
  code: string,
  body?: object,
  signal?: AbortSignal,
) {
  const response = await fetch('/api/' + path, {
    signal: signal ?? AbortSignal.timeout(15_000),
    headers: {
      'x-contour-operator': code,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
  const data: unknown = await response.json()
  if (!response.ok) {
    const result = z.object({ message: z.string() }).safeParse(data)
    throw Error(
      result.success ? result.data.message : 'Operator request failed. Retry.',
    )
  }
  return schema.parse(data)
}

export function useAgent() {
  const [enabled, setEnabled] = useState(false)
  const [session, setSession] = useState<{ info: AgentInfo; code: string }>()
  useEffect(() => {
    const controller = new AbortController()
    void api('operator-status', availability, '', undefined, controller.signal)
      .then((value) => setEnabled(value.enabled))
      .catch(() => {})
    return () => controller.abort()
  }, [])
  async function connect(code: string) {
    const info = await api('agent/account', agentInfo, code)
    setSession({ info, code })
  }
  return { enabled, session, connect }
}

function inputUnits(form: FormData, name: string, decimals: number) {
  const raw = String(form.get(name) ?? '')
  if (
    !/^\d{1,12}(?:\.\d{1,8})?$/.test(raw) ||
    (raw.split('.')[1]?.length ?? 0) > decimals
  )
    throw Error('Enter valid limits in the units shown.')
  return parseUnits(raw, decimals).toString()
}

function tokenPair(first: string, second: string) {
  return (
    formatUnits(BigInt(first), 8) +
    ' WHBAR, ' +
    formatUnits(BigInt(second), 6) +
    ' SAUCE'
  )
}

export function AgentSheet({
  agent,
  mode,
  basis,
  plan,
  reserve,
  canAuthorize,
  authorize,
  close,
}: {
  agent: ReturnType<typeof useAgent>
  mode: 'activity' | 'authorize' | undefined
  basis: Snapshot
  plan?: Plan
  reserve: string
  close: () => void
  canAuthorize: boolean
  authorize: (envelope: AgentEnvelope, code: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [viewing, setViewing] = useState<string>()
  const [review, setReview] = useState<RemovalReview>()
  const [activity, setActivity] = useState<AgentActivity[]>([])
  const [showing, setShowing] = useState(false)
  const code = agent.session?.code
  const [readIssue, setReadIssue] = useState('')
  const selected = activity.find((entry) => entry.id === viewing)
  const displayMode = mode === 'authorize' && canAuthorize ? mode : 'activity'
  const hasActive = activity.some((entry) => entry.busy)

  useEffect(() => {
    if (mode && dialog.current && !dialog.current.open)
      dialog.current.showModal()
  }, [mode])

  useEffect(() => {
    if (!code || !mode) return
    // The API has no browser storage dependency. The local journal is authoritative.
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function poll(access: string) {
      try {
        const data = await api(
          'agent/activity',
          list,
          access,
          undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        )
        if (!controller.signal.aborted) {
          setActivity(data)
          setReadIssue('')
        }
      } catch {
        if (!controller.signal.aborted)
          setReadIssue('Activity updates unavailable. Retrying.')
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void poll(access), 2500)
    }
    void poll(code)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [code, mode])

  async function action(task: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await task()
    } catch (problem) {
      setError(
        problem instanceof Error
          ? problem.message
          : 'Operator request failed. Retry.',
      )
    } finally {
      setBusy(false)
    }
  }

  const info = agent.session?.info
  const actionPath = selected && 'agent/activity/' + selected.id
  function submitAction(name: string, reviewId?: string) {
    if (!code || !actionPath) return
    void action(async () => {
      const next = await api(actionPath, agentActivity, code, {
        action: name,
        ...(reviewId ? { review: reviewId } : {}),
      })
      setActivity((current) =>
        current.map((entry) => (entry.id === next.id ? next : entry)),
      )
      setReview(undefined)
    })
  }

  function submitLimits(form: FormData) {
    if (!info || !code || !canAuthorize) return
    const limits = agentEnvelope.parse({
      recipient: info.address,
      maxTokens: [inputUnits(form, 'whbar', 8), inputUnits(form, 'sauce', 6)],
      minQuote: inputUnits(form, 'quote', basis.quote.decimals),
      gasBuffer: inputUnits(form, 'gas', 8),
      maxFees: inputUnits(form, 'fees', 8),
      maxPositions: Number(form.get('positions')),
      maxTransactions: Number(form.get('transactions')),
      minutes: Number(form.get('minutes')),
    })
    authorize(limits, code)
    dialog.current?.close()
  }

  return (
    <dialog
      ref={dialog}
      className="wallet-sheet agent-sheet"
      aria-labelledby="agent-heading"
      onClose={() => {
        setError('')
        setReview(undefined)
        setShowing(false)
        close()
      }}
    >
      <header className="inline-controls">
        <h1 id="agent-heading">
          {review
            ? 'Review removal'
            : displayMode === 'authorize'
              ? 'Authorize agent execution'
              : 'Hedera activity'}
        </h1>
        <form method="dialog">
          <button className="quiet-action" type="submit" autoFocus>
            Close
          </button>
        </form>
      </header>
      {readIssue && displayMode === 'activity' && (
        <p role="status">{readIssue}</p>
      )}
      {error && (
        <p role="alert" className="wallet-error">
          {error}
        </p>
      )}
      {!info ? (
        <form
          className="wallet-details"
          method="post"
          action="/api/agent/account"
          onSubmit={(event) => {
            event.preventDefault()
            const access = String(
              new FormData(event.currentTarget).get('code') ?? '',
            )
            void action(() => agent.connect(access))
          }}
        >
          <label className="field">
            <span>Private operator code</span>
            <input
              name="code"
              type={showing ? 'text' : 'password'}
              required
              minLength={24}
              maxLength={200}
              autoComplete="current-password"
            />
          </label>
          <div className="toolbar-buttons">
            <button
              className="quiet-action"
              type="button"
              aria-pressed={showing}
              onClick={() => setShowing(!showing)}
            >
              Show code
            </button>
            <button
              className="quiet-action primary-action"
              type="submit"
              disabled={busy}
            >
              Connect operator
            </button>
          </div>
        </form>
      ) : (
        <div className="wallet-details">
          <div className="context-strip">
            <span>Hedera Testnet</span>
            <span>SaucerSwap V2</span>
            <span>WHBAR/SAUCE</span>
            <span>0.30%</span>
          </div>
          <p>
            Operator and NFT owner{' '}
            <a href={links + 'account/' + info.account}>{info.account}</a>
          </p>
          {displayMode === 'authorize' ? (
            <>
              <p>
                The Committee can mint its selected ranges within these limits.
                Each range is a separate transaction. A verified HCS decision is
                required before liquidity signing.
              </p>
              <dl>
                <div>
                  <dt>Operator balances</dt>
                  <dd>
                    {basis.baseIsToken0
                      ? tokenPair(basis.base.raw, basis.quote.raw)
                      : tokenPair(basis.quote.raw, basis.base.raw)}
                    {', '}
                    {basis.gas?.amount ?? 'Unavailable'} HBAR
                  </dd>
                </div>
                <div>
                  <dt>Mandate reserve</dt>
                  <dd>
                    {reserve} {basis.quote.symbol}
                  </dd>
                </div>
                <div>
                  <dt>Snapshot observed</dt>
                  <dd>
                    {basis.observedAt &&
                      new Date(basis.observedAt).toLocaleTimeString()}
                  </dd>
                </div>
                {plan && (
                  <div>
                    <dt>Current compiler allocation</dt>
                    <dd>
                      {plan.positions.length} ranges, max error{' '}
                      {plan.maxError.toPrecision(4)} {basis.quote.symbol}
                    </dd>
                  </div>
                )}
              </dl>
              <p>
                Fee limits include HCS, token allowance, and up to one network
                fee cap plus the current protocol mint fee per range. The V2
                mint requires the exact simulated token minima.
              </p>
              <form
                className="wallet-details"
                method="post"
                action="/api/committee"
                aria-labelledby="agent-heading"
                onSubmit={(event) => {
                  event.preventDefault()
                  const form = new FormData(event.currentTarget)
                  void action(async () => submitLimits(form))
                }}
              >
                <fieldset className="form-section" disabled={busy}>
                  <legend>Run limits</legend>
                  {(
                    [
                      [
                        'whbar',
                        'Maximum WHBAR commitment',
                        8,
                        (() => {
                          const maxWhbar = basis.baseIsToken0
                            ? tokenAmount(basis.base)
                            : tokenAmount(basis.quote)
                          const raw = plan?.positions.reduce(
                            (sum, p) =>
                              sum +
                              BigInt(
                                basis.baseIsToken0 ? p.baseRaw : p.quoteRaw,
                              ),
                            0n,
                          )
                          const suggested =
                            raw && raw > 0n
                              ? Math.min(
                                  maxWhbar,
                                  Number(formatUnits(raw, 8)) * 1.15,
                                )
                              : maxWhbar * 0.5
                          return (
                            suggested.toFixed(6).replace(/\.?0+$/, '') || '0'
                          )
                        })(),
                      ],
                      [
                        'sauce',
                        'Maximum SAUCE commitment',
                        6,
                        (() => {
                          const maxSauce = basis.baseIsToken0
                            ? tokenAmount(basis.quote)
                            : tokenAmount(basis.base)
                          const raw = plan?.positions.reduce(
                            (sum, p) =>
                              sum +
                              BigInt(
                                basis.baseIsToken0 ? p.quoteRaw : p.baseRaw,
                              ),
                            0n,
                          )
                          const suggested =
                            raw && raw > 0n
                              ? Math.min(
                                  maxSauce,
                                  Number(formatUnits(raw, 6)) * 1.15,
                                )
                              : 0
                          return (
                            suggested.toFixed(6).replace(/\.?0+$/, '') || '0'
                          )
                        })(),
                      ],
                      [
                        'quote',
                        'Minimum quote reserve (' + basis.quote.symbol + ')',
                        basis.quote.decimals,
                        reserve,
                      ],
                      ['gas', 'Minimum HBAR gas buffer', 8, '1'],
                      ['fees', 'Maximum fees (HBAR)', 8, '5'],
                    ] as const
                  ).map(([name, label, precision, defaultValue]) => (
                    <label
                      className="field"
                      key={
                        name +
                        ':' +
                        basis.id +
                        ':' +
                        (plan?.planId ?? '') +
                        ':' +
                        reserve
                      }
                    >
                      <span>{label}</span>
                      <input
                        name={name}
                        defaultValue={defaultValue}
                        inputMode="decimal"
                        required
                        maxLength={22}
                        pattern={
                          '[0-9]{1,12}(?:[.][0-9]{1,' + precision + '})?'
                        }
                      />
                    </label>
                  ))}
                  {(
                    [
                      [
                        'positions',
                        'Maximum positions',
                        1,
                        3,
                        Math.max(1, Math.min(3, plan?.positions.length ?? 2)),
                      ],
                      [
                        'transactions',
                        'Maximum transactions, including HCS',
                        2,
                        8,
                        6,
                      ],
                      [
                        'minutes',
                        'Authorization expires in (minutes)',
                        1,
                        15,
                        10,
                      ],
                    ] as const
                  ).map(([name, label, min, max, defaultValue]) => (
                    <label
                      className="field"
                      key={name + ':' + (plan?.planId ?? '')}
                    >
                      <span>{label}</span>
                      <input
                        name={name}
                        defaultValue={defaultValue}
                        type="number"
                        inputMode="numeric"
                        required
                        min={min}
                        max={max}
                      />
                    </label>
                  ))}
                </fieldset>
                <button
                  type="submit"
                  className="quiet-action primary-action"
                  disabled={busy}
                >
                  Authorize and convene
                </button>
              </form>
            </>
          ) : review ? (
            <section className="form-section">
              <h2>Position #{review.serial}</h2>
              <p>
                Withdraw all liquidity and collect to {info.account}. The NFT
                stays with the operator with zero liquidity after confirmation.
              </p>
              <p>Raw liquidity {review.liquidity}</p>
              <p>
                Minimum principal {tokenPair(...review.minimum)}, fee cap{' '}
                {formatUnits(BigInt(review.fee), 8)} HBAR
              </p>
              <div className="toolbar-buttons">
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() => setReview(undefined)}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="quiet-action primary-action"
                  disabled={busy || hasActive}
                  onClick={() => submitAction('remove', review.id)}
                >
                  Confirm removal
                </button>
              </div>
            </section>
          ) : selected ? (
            <>
              <button
                type="button"
                className="quiet-action"
                onClick={() => setViewing(undefined)}
              >
                All activity
              </button>
              <AgentReceipt entry={selected} />
              <div className="toolbar-buttons">
                {selected.canRecover && (
                  <button
                    type="button"
                    className="quiet-action"
                    disabled={busy || hasActive}
                    onClick={() => submitAction('check')}
                  >
                    Check status
                  </button>
                )}
                {selected.canRetryAudit && (
                  <button
                    type="button"
                    className="quiet-action"
                    disabled={busy || hasActive}
                    onClick={() => submitAction('audit')}
                  >
                    Retry HCS outcome
                  </button>
                )}
                {!selected.revoked &&
                  (selected.status === 'authorized' ||
                    selected.status === 'executing' ||
                    selected.status === 'unknown' ||
                    selected.status === 'partial') && (
                    <button
                      type="button"
                      className="quiet-action"
                      disabled={busy}
                      onClick={() => submitAction('revoke')}
                    >
                      Revoke authorization
                    </button>
                  )}
                {!selected.revoked &&
                  selected.expires > Date.now() &&
                  !selected.canRecover &&
                  selected.decision === 'SELECT' &&
                  selected.steps.some(
                    (step) => step.kind === 'decision' && step.audit,
                  ) &&
                  !selected.steps.some(
                    (step) =>
                      step.kind === 'outcome' || step.state === 'failed',
                  ) &&
                  (selected.status === 'partial' ||
                    selected.status === 'refused') && (
                    <button
                      type="button"
                      className="quiet-action"
                      disabled={busy || hasActive}
                      onClick={() => submitAction('resume')}
                    >
                      Resume authorized ranges
                    </button>
                  )}
              </div>
              {selected.steps
                .flatMap((step) => (step.position ? [step.position] : []))
                .filter(
                  ({ serial }) =>
                    !selected.steps.some(
                      (step) =>
                        step.kind === 'remove' &&
                        step.collected &&
                        step.label === 'Remove position #' + serial,
                    ),
                )
                .map(({ serial }) => (
                  <button
                    key={serial}
                    type="button"
                    className="quiet-action"
                    disabled={
                      busy ||
                      hasActive ||
                      selected.steps.some((step) => step.state === 'submitted')
                    }
                    onClick={() => {
                      if (code)
                        void action(async () =>
                          setReview(
                            await api(
                              'agent/review/' + selected.id,
                              removalReview,
                              code,
                              { serial },
                            ),
                          ),
                        )
                    }}
                  >
                    Review removal #{serial}
                  </button>
                ))}
            </>
          ) : (
            <section className="wallet-progress">
              <h2>Committee runs</h2>
              <p role="status">
                {!activity.length
                  ? 'No authorized runs.'
                  : activity.some((entry) => entry.busy)
                    ? 'An operator run is in progress.'
                    : ''}
              </p>
              <ul>
                {activity.map((entry) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      className="quiet-action activity-btn"
                      onClick={() => setViewing(entry.id)}
                    >
                      <span>{entry.decision ?? 'Committee'}</span>{' '}
                      <span className="status-pill">
                        {status[entry.status]}
                      </span>{' '}
                      <code className="mono">{entry.id.slice(0, 8)}</code>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </dialog>
  )
}

function AgentReceipt({ entry }: { entry: AgentActivity }) {
  const positions = entry.steps.flatMap((step) =>
    step.position ? [step.position] : [],
  )
  const audited = entry.steps.filter((step) => step.audit)
  const planned = entry.planned
  const curve = planned?.curve
  const authorization = entry.envelope
  const quoteDecimals = entry.baseIsToken0 ? 6 : 8
  return (
    <div className="wallet-progress">
      <h2>{status[entry.status]}</h2>
      <p role="status">
        {entry.message ??
          (entry.revoked
            ? 'Authorization revoked.'
            : entry.busy
              ? 'Operator run in progress.'
              : '')}
      </p>
      {planned && (
        <div className="hedera-receipt-strip">
          <div className="receipt-strip-steps">
            <span>
              <CheckIcon size={13} /> Hedera Testnet
            </span>
            <span>
              <CheckIcon size={13} /> {planned.positions.length} planned
            </span>
            <span>
              <CheckIcon size={13} /> {positions.length} confirmed on SaucerSwap
              V2
            </span>
            <span>
              {audited.length > 0 ? (
                <>
                  <CheckIcon size={13} /> {audited.length} HCS records
                </>
              ) : (
                'HCS pending'
              )}
            </span>
          </div>
          {audited.length > 0 && (
            <div className="receipt-strip-links">
              {audited.map(
                (step) =>
                  step.audit && (
                    <a
                      key={step.id}
                      href={links + 'transaction/' + step.id}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {step.kind === 'decision' ? 'Decision' : 'Outcome'} #
                      {step.audit.sequence} <ExternalLinkIcon size={12} />
                    </a>
                  ),
              )}
            </div>
          )}
        </div>
      )}
      {authorization && (
        <details>
          <summary>Run authorization</summary>
          <dl>
            <div>
              <dt>Recipient</dt>
              <dd>{authorization.recipient}</dd>
            </div>
            <div>
              <dt>Token limits</dt>
              <dd>{tokenPair(...authorization.maxTokens)}</dd>
            </div>
            <div>
              <dt>Minimum reserve</dt>
              <dd>
                {formatUnits(BigInt(authorization.minQuote), quoteDecimals)}{' '}
                {entry.quoteSymbol}
              </dd>
            </div>
            <div>
              <dt>HBAR fee cap / gas buffer</dt>
              <dd>
                {formatUnits(BigInt(authorization.maxFees), 8)} /{' '}
                {formatUnits(BigInt(authorization.gasBuffer), 8)}
              </dd>
            </div>
            <div>
              <dt>Positions / transactions</dt>
              <dd>
                {authorization.maxPositions} / {authorization.maxTransactions}
              </dd>
            </div>
            <div>
              <dt>Expiry</dt>
              <dd>
                {new Date(entry.expires).toLocaleTimeString()}
                {entry.revoked ? ' (revoked)' : ''}
              </dd>
            </div>
          </dl>
        </details>
      )}
      {entry.discrepancy && <p>{entry.discrepancy}</p>}
      {entry.balances && (
        <p>Remaining after mint: {tokenPair(...entry.balances)}</p>
      )}
      {curve && curve.length > 1 && entry.deployed && (
        <PrincipalComparison
          lower={curve[0]?.price ?? 0}
          upper={curve.at(-1)?.price ?? 1}
          symbol={entry.quoteSymbol ?? 'quote'}
          planned={curve.map(({ price, compiled }) => ({
            price,
            value: compiled,
          }))}
          actual={entry.deployed.map(({ price, compiled }) => ({
            price,
            value: compiled,
          }))}
        />
      )}
      {entry.steps.some(
        ({ kind }) => kind !== 'decision' && kind !== 'outcome',
      ) && (
        <section>
          <h2>Liquidity operations</h2>
          <ol>
            {entry.steps
              .filter(({ kind }) => kind !== 'decision' && kind !== 'outcome')
              .map((step) => (
                <li key={step.id}>
                  {step.label}:{' '}
                  <span className="status-pill">
                    {step.state === 'submitted'
                      ? 'Confirmation pending'
                      : step.state}
                  </span>{' '}
                  <a href={links + 'transaction/' + step.id}>HashScan</a>
                  {step.observedFee && (
                    <p>
                      Network fee {formatUnits(BigInt(step.observedFee), 8)}{' '}
                      HBAR
                      {step.protocolFee && step.state === 'confirmed'
                        ? ', protocol mint fee ' +
                          formatUnits(BigInt(step.protocolFee), 8) +
                          ' HBAR'
                        : ''}
                    </p>
                  )}
                  {step.position && (
                    <>
                      <p>
                        <a
                          href={
                            links + 'token/0.0.1310436/' + step.position.serial
                          }
                        >
                          Position #{step.position.serial}
                        </a>{' '}
                        (owner {step.position.owner})
                      </p>
                      <p>
                        Ticks {step.position.ticks.join(' to ')} (
                        {step.position.liquidity} raw liquidity)
                      </p>
                      {planned?.positions[step.index] && (
                        <p>
                          Planned raw liquidity{' '}
                          {planned.positions[step.index]?.liquidityRaw}:{' '}
                          {tokenPair(
                            ...(entry.baseIsToken0
                              ? ([
                                  planned.positions[step.index]?.baseRaw ?? '0',
                                  planned.positions[step.index]?.quoteRaw ??
                                    '0',
                                ] as const)
                              : ([
                                  planned.positions[step.index]?.quoteRaw ??
                                    '0',
                                  planned.positions[step.index]?.baseRaw ?? '0',
                                ] as const)),
                          )}
                        </p>
                      )}
                      <p>
                        Confirmed token debit{' '}
                        {tokenPair(...step.position.debits)}
                      </p>
                    </>
                  )}
                  {step.collected && (
                    <p>Collected {tokenPair(...step.collected)}</p>
                  )}
                </li>
              ))}
          </ol>
        </section>
      )}
      <section className="form-section">
        <h2>Decision receipt</h2>
        <p>{entry.decision ?? 'Awaiting Committee decision'}</p>
        {entry.auditIssue && (
          <p role="status" className="wallet-error">
            {entry.auditIssue}
          </p>
        )}
        <ul>
          {audited.map(
            (step) =>
              step.audit && (
                <li key={step.id}>
                  {step.kind === 'decision'
                    ? 'Decision recorded on HCS'
                    : 'Outcome recorded on HCS'}{' '}
                  on{' '}
                  <a href={links + 'topic/' + step.audit.topic}>
                    {step.audit.topic}
                  </a>{' '}
                  (
                  <a href={links + 'transaction/' + step.id}>
                    Sequence {step.audit.sequence}
                  </a>
                  , {step.audit.timestamp})
                </li>
              ),
          )}
        </ul>
        {entry.mandateHash && (
          <details>
            <summary>Record references</summary>
            <dl>
              <div>
                <dt>Mandate</dt>
                <dd>{entry.mandateHash}</dd>
              </div>
              <div>
                <dt>Pool snapshot</dt>
                <dd>{entry.snapshotHash}</dd>
              </div>
              <div>
                <dt>Compared candidates</dt>
                <dd>{entry.candidatesHash}</dd>
              </div>
              {entry.planHash && (
                <div>
                  <dt>Selected plan</dt>
                  <dd>{entry.planHash}</dd>
                </div>
              )}
            </dl>
          </details>
        )}
      </section>
    </div>
  )
}
