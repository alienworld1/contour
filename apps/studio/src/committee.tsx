import { useId, useState } from 'react'
import { scaleLinear } from 'd3-scale'
import {
  labels,
  marketMetric,
  objective,
  objectiveLabels,
  objectives,
  runStages,
} from '../../../packages/contracts/committee.ts'
import type {
  CommitteeRun,
  InferredMandate,
  Preferences,
} from '../../../packages/contracts/committee.ts'
import type {
  Plan,
  Snapshot,
  Study,
} from '../../../packages/contracts/compile.ts'
import { AmountField } from './mandate.tsx'
import { compact, measure } from './study.ts'
import type { HederaReceiptEvidence } from './recorded-committee.ts'
import { CheckIcon, DownloadIcon, ExternalLinkIcon } from './icons.tsx'

type DisplayBasis = {
  base: { symbol: string }
  quote: { symbol: string }
  spot: number
  reference: string
}
export function depthLabel(depth: Study['depth'], basis: DisplayBasis) {
  if (depth.kind === 'none') return 'No capacity requirement'
  if (depth.kind === 'band')
    return `At least ${measure.format(depth.minimum)} added liquidity from ${depth.lower} to ${depth.upper}`
  const inputs = [
    ...(depth.direction === 'quote'
      ? []
      : [depth.baseInput + ' ' + basis.base.symbol]),
    ...(depth.direction === 'base'
      ? []
      : [depth.quoteInput + ' ' + basis.quote.symbol]),
  ]
  return (
    inputs.join(' and ') + ' exact input, movement ≤ ' + depth.maxMove + '%'
  )
}

export function MandateDraft({
  draft,
  basis,
  apply,
  dismiss,
}: {
  draft: InferredMandate
  basis: Snapshot
  apply: () => void
  dismiss: () => void
}) {
  return (
    <section
      className="form-section inferred-mandate"
      aria-label="Inferred mandate"
    >
      <h3>Review inferred mandate</h3>
      <ul>
        {draft.reserve !== null && (
          <li>
            Required reserve {draft.reserve} {basis.quote.symbol}
          </li>
        )}
        {draft.ceiling !== null && <li>Maximum {draft.ceiling} positions</li>}
        {draft.checkpoints?.length === 0 && <li>Clear payoff checkpoints</li>}
        {draft.checkpoints?.map((point) => (
          <li key={point.price}>
            {point.target} {basis.quote.symbol} at {point.price}{' '}
            <span className="version-tag">
              {point.pinned
                ? 'Required (±' + point.tolerance + ')'
                : 'Soft target'}
            </span>
          </li>
        ))}
        {draft.depth && <li>{depthLabel(draft.depth, basis)}</li>}
        {draft.priority && <li>Priority {objectiveLabels[draft.priority]}</li>}
        {draft.payoffLatitude !== null && (
          <li>
            Payoff latitude {draft.payoffLatitude} {basis.quote.symbol}
          </li>
        )}
      </ul>
      {draft.unresolved.length > 0 && (
        <ul>
          {draft.unresolved.map(({ field, question }, index) => (
            <li key={field + index}>{question}</li>
          ))}
        </ul>
      )}
      <div className="toolbar-buttons">
        <button
          className="quiet-action primary-action"
          type="button"
          onClick={apply}
        >
          Apply and edit
        </button>
        <button className="quiet-action" type="button" onClick={dismiss}>
          Discard draft
        </button>
      </div>
    </section>
  )
}

export function MandatePreferences({
  preferences,
  quote,
  change,
}: {
  preferences: Preferences
  quote: string
  change: (value: Preferences) => void
}) {
  return (
    <fieldset className="form-section" id="committee-priorities">
      <legend>Committee priorities</legend>
      <label className="field">
        <span>First priority</span>
        <select
          value={preferences.priority ?? ''}
          onChange={(event) => {
            const priority = objective.safeParse(event.currentTarget.value)
            change({
              ...preferences,
              priority: priority.success ? priority.data : null,
            })
          }}
        >
          <option value="">Choose a priority</option>
          {objectives.map((item) => (
            <option key={item} value={item}>
              {objectiveLabels[item]}
            </option>
          ))}
        </select>
      </label>
      <AmountField
        label="Payoff latitude"
        value={preferences.payoffLatitude}
        unit={quote}
        onChange={(payoffLatitude) =>
          change({ ...preferences, payoffLatitude })
        }
      />
      <p className="field-note">
        Extra payoff error allowed to favor another objective or fewer ranges.
      </p>
      {preferences.unresolved.map((issue, index) => (
        <label className="pin-label" key={issue.field + index}>
          <input
            type="checkbox"
            checked={false}
            onChange={() =>
              change({
                ...preferences,
                unresolved: preferences.unresolved.filter(
                  (_, i) => i !== index,
                ),
              })
            }
          />
          <span>
            {issue.question} <strong>Resolved</strong>
          </span>
        </label>
      ))}
    </fieldset>
  )
}

export type Overlay = {
  plan: Plan
  label: string
  style: 'cfo' | 'maker' | 'chair'
}
export function overlayFor(run: CommitteeRun, plan: Plan): Overlay {
  const authors = [
    ...new Set(
      run.proposals
        .filter(({ planId }) => planId === plan.planId)
        .map(({ role }) => role),
    ),
  ]
  return {
    plan,
    label: authors.length
      ? authors.join(' / ')
      : plan.positions.length
        ? 'Evaluated plan'
        : 'Hold assets',
    style:
      authors.length !== 1 ? 'chair' : authors[0] === 'CFO' ? 'cfo' : 'maker',
  }
}

export function RoleMark({ style }: { style: Overlay['style'] }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      className={'role-mark ' + style}
      aria-hidden="true"
    >
      {style === 'cfo' && (
        <>
          <path d="M5 5h14v14H5z" />
          <circle cx="9" cy="15" r="1.5" />
        </>
      )}
      {style === 'maker' && <path d="M4 17h5M8 12h7m-3-5h8" />}
      {style === 'chair' && (
        <>
          <path d="M3 5q5 0 9 7t9 7M3 19q5 0 9-7t9-7" />
          <circle cx="12" cy="12" r="1.5" />
        </>
      )}
    </svg>
  )
}

function downloadEvaluation(run: CommitteeRun) {
  // The poll capability is only needed by this browser session.
  const { id, ...evaluation } = run
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(evaluation, null, 2)], {
      type: 'application/json',
    }),
  )
  const link = document.createElement('a')
  link.href = url
  link.download = `contour-evaluation-${id.slice(0, 8)}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function DecisionPlot({
  run,
  basis,
  active,
  select,
  metricLabel,
}: {
  run: CommitteeRun
  basis: DisplayBasis
  active?: string
  select: (id: string) => void
  metricLabel: string
}) {
  const tradeMode = run.request.design.depth.kind === 'trade'
  const points = run.plans.map((p) => ({
    plan: p,
    depth: marketMetric(p, basis.spot),
  }))
  const sorted = points.toSorted(
    (a, b) =>
      a.plan.maxError - b.plan.maxError ||
      (tradeMode ? a.depth - b.depth : b.depth - a.depth),
  )
  const frontier: typeof sorted = []
  for (const item of sorted) {
    const prev = frontier.at(-1)
    if (!prev) {
      frontier.push(item)
      continue
    }
    const betterDepth = tradeMode
      ? item.depth < prev.depth - 1e-9
      : item.depth > prev.depth + 1e-9
    if (betterDepth) frontier.push(item)
  }

  const x = scaleLinear(
    [0, Math.max(1e-12, ...points.map(({ plan }) => plan.maxError))],
    [52, 286],
  ).nice()
  const y = scaleLinear(
    [0, Math.max(1e-12, ...points.map(({ depth }) => depth))],
    [124, 18],
  ).nice()
  return (
    <figure className="decision-plot">
      <figcaption className="meta-row">
        <span>{metricLabel}</span>
        <span className="meta-muted">
          {tradeMode ? 'Lower is better' : 'Higher is deeper'}
        </span>
        {frontier.length >= 2 && (
          <span className="frontier-legend">
            <i /> Evaluated frontier
          </span>
        )}
      </figcaption>
      <svg
        viewBox="0 0 308 168"
        role="img"
        aria-label={
          metricLabel +
          ' versus maximum checkpoint error. Values are in the comparison table.'
        }
      >
        {y.ticks(3).map((value) => (
          <g key={value}>
            <line
              className="grid-line"
              x1={52}
              x2={286}
              y1={y(value)}
              y2={y(value)}
            />
            <text
              className="axis-text"
              textAnchor="end"
              x={46}
              y={y(value) + 3}
            >
              {compact.format(value)}
            </text>
          </g>
        ))}
        <path className="plot-axis" d="M52 18V124H286" />
        {x.ticks(3).map((value) => (
          <text
            key={value}
            className="axis-text"
            textAnchor="middle"
            x={x(value)}
            y={139}
          >
            {compact.format(value)}
          </text>
        ))}
        <text className="axis-text" textAnchor="middle" x={169} y={156}>
          Max error ({basis.quote.symbol})
        </text>
        {frontier.length >= 2 && (
          <polyline
            className="frontier-line"
            points={frontier
              .map(({ plan, depth }) => `${x(plan.maxError)},${y(depth)}`)
              .join(' ')}
          />
        )}
        {points.map(({ plan, depth }) => {
          const { style } = overlayFor(run, plan)
          return (
            <g
              key={plan.planId}
              transform={`translate(${x(plan.maxError)},${y(depth)})`}
              className={'decision-point ' + style}
              onClick={() => select(plan.planId)}
            >
              <title>
                {style === 'chair'
                  ? 'Evaluated plan'
                  : overlayFor(run, plan).label}
                : {measure.format(plan.maxError)} {basis.quote.symbol},{' '}
                {measure.format(depth)}
              </title>
              {active === plan.planId && (
                <circle className="active-point" r="8" />
              )}
              {run.decision?.kind === 'SELECT' &&
                run.decision.planId === plan.planId &&
                active !== plan.planId && (
                  <circle className="decision-ring" r="8" />
                )}
              {style === 'cfo' ? (
                <rect x="-3.5" y="-3.5" width="7" height="7" />
              ) : style === 'maker' ? (
                <rect x="-4.5" y="-2.25" width="9" height="4.5" />
              ) : (
                <circle r="3.5" />
              )}
            </g>
          )
        })}
      </svg>
    </figure>
  )
}

const columns = ['error', 'reserve', 'depth', 'count'] as const
type Column = (typeof columns)[number]
function ComparisonTable({
  run,
  basis,
  active,
  select,
  metricLabel,
}: Parameters<typeof DecisionPlot>[0]) {
  const caption = useId()
  const [sort, setSort] = useState<{
    column: Column
    direction: 'ascending' | 'descending'
  }>({
    column: 'error',
    direction: 'ascending',
  })
  const columnLabels: Record<Column, string> = {
    error: 'Max error (' + basis.quote.symbol + ')',
    reserve: 'Reserve (' + basis.quote.symbol + ')',
    depth: metricLabel,
    count: 'Positions',
  }
  function values(plan: Plan): Record<Column, number> {
    return {
      error: plan.maxError,
      reserve: plan.freeQuote,
      depth: marketMetric(plan, basis.spot),
      count: plan.positions.length,
    }
  }
  const rows = run.plans.toSorted(
    (a, b) =>
      (values(a)[sort.column] - values(b)[sort.column]) *
      (sort.direction === 'ascending' ? 1 : -1),
  )
  return (
    <>
      <div
        className="committee-table"
        tabIndex={0}
        role="region"
        aria-labelledby={caption}
      >
        <table className="data-table">
          <caption id={caption}>Evaluated plans</caption>
          <thead>
            <tr>
              <th scope="col">Plan</th>
              {columns.map((column) => (
                <th
                  key={column}
                  scope="col"
                  aria-sort={
                    sort.column === column ? sort.direction : undefined
                  }
                >
                  <button
                    type="button"
                    aria-description="Sortable"
                    onClick={() =>
                      setSort((previous) => ({
                        column,
                        direction:
                          previous.column === column &&
                          previous.direction === 'ascending'
                            ? 'descending'
                            : 'ascending',
                      }))
                    }
                  >
                    {columnLabels[column]}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((plan) => (
              <tr key={plan.planId} data-selected={active === plan.planId}>
                <th scope="row">
                  <button
                    type="button"
                    className="point-select"
                    aria-pressed={active === plan.planId}
                    onClick={() => select(plan.planId)}
                  >
                    {overlayFor(run, plan).label}{' '}
                    <code>{plan.planId.slice(0, 6)}</code>
                  </button>
                </th>
                {columns.map((column) => (
                  <td key={column}>{measure.format(values(plan)[column])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="sr-only" role="status">
        Sorted by {columnLabels[sort.column]}, {sort.direction}.
      </p>
    </>
  )
}

export function HederaReceiptStrip({
  receipt,
}: {
  receipt: HederaReceiptEvidence
}) {
  return (
    <section
      className="hedera-receipt-strip"
      aria-label="Hedera execution and HCS decision receipt"
    >
      <div className="receipt-strip-steps">
        <span>
          <CheckIcon size={13} /> Hedera Testnet
        </span>
        <span>
          <CheckIcon size={13} /> Authorized Agent
        </span>
        <span>
          <CheckIcon size={13} /> SaucerSwap V2 (
          {receipt.mints.map((m) => `#${m.serial}`).join(', ')})
        </span>
        <span>
          <CheckIcon size={13} /> HCS Decision #{receipt.decisionSequence} &amp;
          Outcome #{receipt.outcomeSequence}
        </span>
      </div>
      <div className="receipt-strip-links">
        {receipt.mints.map((mint) => (
          <a
            key={mint.serial}
            href={mint.hashscanUrl}
            target="_blank"
            rel="noreferrer"
          >
            Mint #{mint.serial} <ExternalLinkIcon size={12} />
          </a>
        ))}
        <a href={receipt.decisionUrl} target="_blank" rel="noreferrer">
          HCS #{receipt.decisionSequence} <ExternalLinkIcon size={12} />
        </a>
        <a href={receipt.outcomeUrl} target="_blank" rel="noreferrer">
          Outcome #{receipt.outcomeSequence} <ExternalLinkIcon size={12} />
        </a>
        <a href={receipt.topicUrl} target="_blank" rel="noreferrer">
          Topic {receipt.topicId} <ExternalLinkIcon size={12} />
        </a>
      </div>
    </section>
  )
}

export function CommitteeResults({
  run,
  stale,
  active,
  comparison,
  select,
  compare,
  clarify,
  recorded,
  hederaReceipt,
  onApplyPlan,
}: {
  run: CommitteeRun
  stale: boolean
  active?: string
  comparison?: string
  select: (id: string) => void
  compare: (id: string | undefined) => void
  clarify: (field: string) => void
  recorded: boolean
  hederaReceipt?: HederaReceiptEvidence
  onApplyPlan?: (plan: Plan) => void
}) {
  const basis: DisplayBasis = {
    spot: run.context.spot,
    reference: run.context.reference,
    base: { symbol: run.context.base },
    quote: { symbol: run.context.quote },
  }
  const plan = run.plans.find(({ planId }) => planId === active)
  const result = run.decision
  const decidedPlan =
    result && 'planId' in result
      ? run.plans.find(({ planId }) => planId === result.planId)
      : undefined
  const running = run.status === 'running'
  const latest = run.events.at(-1)
  const metricLabel =
    run.request.design.depth.kind === 'trade'
      ? 'Max movement (%)'
      : run.request.design.depth.kind === 'band'
        ? 'Min added band liquidity'
        : 'Added liquidity at spot'
  return (
    <>
      <section className="form-section committee-progress">
        <ol className="stage-rail" aria-label="Committee stages">
          {runStages.map((stage) => {
            const recorded = run.events.some((entry) => entry.stage === stage)
            return (
              <li
                key={stage}
                data-stage={
                  recorded ? 'recorded' : running ? 'pending' : 'skipped'
                }
              >
                <span>{stage}</span>
                {!running && !recorded && (
                  <span className="sr-only"> (skipped)</span>
                )}
              </li>
            )
          })}
        </ol>
        <p role="status" className="field-note">
          {stale
            ? 'The mandate or snapshot changed. Reconvene for a current decision.'
            : latest?.detail || 'Starting Committee.'}
        </p>
        {run.events.length > 0 && (
          <details>
            <summary>Session activity ({run.events.length})</summary>
            <ol className="stage-log">
              {run.events.map(({ at, stage, detail }, index) => (
                <li key={at + index}>
                  <span className="event-stage">{stage}</span>
                  <span className="event-detail">{detail}</span>
                </li>
              ))}
            </ol>
          </details>
        )}
      </section>
      {run.status === 'interrupted' && (
        <p className="committee-error">
          <strong>Run interrupted.</strong> {run.message}
        </p>
      )}
      {result && (
        <section className="form-section committee-outcome">
          <div className="committee-role">
            <RoleMark style="chair" />
            <h3>{labels[result.kind]}</h3>
            {result.kind === 'HOLD' && (
              <span className="decision-chip hold">0 trades</span>
            )}
          </div>
          {decidedPlan ? (
            <>
              <dl className="mini-metrics">
                <div>
                  <dt>Max error</dt>
                  <dd>
                    {measure.format(decidedPlan.maxError)} {basis.quote.symbol}
                  </dd>
                </div>
                <div>
                  <dt>Free {basis.quote.symbol}</dt>
                  <dd>{measure.format(decidedPlan.freeQuote)}</dd>
                </div>
                <div>
                  <dt>Positions</dt>
                  <dd>{decidedPlan.positions.length}</dd>
                </div>
                <div>
                  <dt>{metricLabel}</dt>
                  <dd>
                    {measure.format(marketMetric(decidedPlan, basis.spot))}
                  </dd>
                </div>
              </dl>
              <p className="chair-explanation">{result.explanation}</p>
            </>
          ) : (
            <p className="chair-explanation">{result.explanation}</p>
          )}
          {run.request.preferences.priority && (
            <p className="priority-note">
              Priority:{' '}
              <strong>
                {objectiveLabels[run.request.preferences.priority]}
              </strong>
            </p>
          )}
          {'planId' in result && (
            <div className="toolbar-buttons">
              <span className="plan-ref-tag">
                Decision plan{' '}
                <code className="plan-code">{result.planId.slice(0, 6)}</code>
              </span>
              {result.kind === 'SELECT' &&
                decidedPlan &&
                onApplyPlan &&
                !stale && (
                  <button
                    type="button"
                    className="quiet-action primary-action"
                    onClick={() => onApplyPlan(decidedPlan)}
                  >
                    {recorded ? 'Inspect on canvas' : 'Apply to Studio'}
                  </button>
                )}
            </div>
          )}
          {result.kind === 'CLARIFY' && (
            <button
              type="button"
              className="quiet-action"
              onClick={() => clarify(result.field)}
            >
              Edit requirement
            </button>
          )}
          {result.kind === 'INFEASIBLE' && (
            <button
              type="button"
              className="quiet-action"
              onClick={() => clarify('checkpoints')}
            >
              Edit mandate
            </button>
          )}
          {hederaReceipt && <HederaReceiptStrip receipt={hederaReceipt} />}
        </section>
      )}
      {run.proposals.length > 0 && (
        <section
          className="form-section committee-proposals"
          aria-label="Role proposals"
        >
          {run.proposals
            .toSorted(
              (a, b) => a.role.localeCompare(b.role) || a.version - b.version,
            )
            .map((proposal) => {
              const allocation = run.plans.find(
                ({ planId }) => planId === proposal.planId,
              )
              if (!allocation) return null
              return (
                <article
                  key={proposal.role + proposal.version}
                  className="proposal-card"
                >
                  <div className="committee-role">
                    <RoleMark
                      style={proposal.role === 'CFO' ? 'cfo' : 'maker'}
                    />
                    <h3>{proposal.role}</h3>{' '}
                    <span className="version-tag">
                      {proposal.version === 1 ? 'Original' : 'Revision'}
                    </span>
                  </div>
                  <p className="proposal-objective">
                    {objectiveLabels[proposal.objective]}
                  </p>
                  <p className="chair-explanation">{proposal.rationale}</p>
                  <dl className="mini-metrics">
                    <div>
                      <dt>Error</dt>
                      <dd>
                        {measure.format(allocation.maxError)}{' '}
                        {basis.quote.symbol}
                      </dd>
                    </div>
                    <div>
                      <dt>Free {basis.quote.symbol}</dt>
                      <dd>{measure.format(allocation.freeQuote)}</dd>
                    </div>
                    <div>
                      <dt>Positions</dt>
                      <dd>{allocation.positions.length}</dd>
                    </div>
                    <div>
                      <dt>{metricLabel}</dt>
                      <dd>
                        {measure.format(marketMetric(allocation, basis.spot))}
                      </dd>
                    </div>
                  </dl>
                  <button
                    type="button"
                    className="quiet-action"
                    aria-pressed={active === proposal.planId}
                    onClick={() => select(proposal.planId)}
                  >
                    Show {proposal.role}{' '}
                    {proposal.version === 1 ? 'original' : 'revision'}
                  </button>
                </article>
              )
            })}
          {run.challenges.length > 0 && (
            <div className="challenge-list">
              <h4>Challenges &amp; revisions</h4>
              <ul>
                {run.challenges.map(({ role, targetId, reason, revision }) => (
                  <li key={role}>
                    <strong>{role}</strong> on{' '}
                    <code>{targetId.slice(0, 6)}</code>: {reason} Requested{' '}
                    {objectiveLabels[revision.objective].toLowerCase()} at
                    ceiling {revision.ceiling}.
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
      {run.plans.length > 0 && (
        <section className="form-section committee-comparison">
          <p className="meta-row">
            <span>{depthLabel(run.request.design.depth, basis)}</span>
            <span className="meta-muted">{basis.reference}</span>
          </p>
          <DecisionPlot
            run={run}
            basis={basis}
            active={active}
            select={select}
            metricLabel={metricLabel}
          />
          <ComparisonTable
            run={run}
            basis={basis}
            active={active}
            select={select}
            metricLabel={metricLabel}
          />
          {run.status !== 'running' && (
            <button
              type="button"
              className="quiet-action icon-action"
              onClick={() => downloadEvaluation(run)}
            >
              <DownloadIcon size={14} />
              Download evaluation
            </button>
          )}
          {plan && (
            <>
              <label className="field">
                <span>Compare with</span>
                <select
                  value={comparison ?? ''}
                  onChange={(event) =>
                    compare(event.currentTarget.value || undefined)
                  }
                >
                  <option value="">None</option>
                  {run.plans
                    .filter((option) => option.planId !== plan.planId)
                    .map((option) => (
                      <option key={option.planId} value={option.planId}>
                        {overlayFor(run, option).label} (
                        {option.planId.slice(0, 6)})
                      </option>
                    ))}
                </select>
              </label>
              <details>
                <summary>Plan {plan.planId.slice(0, 6)} details</summary>
                <p>
                  Compiler reference <code>{plan.planId}</code>
                </p>
                {plan.positions.map(({ ticks, lower, upper }) => (
                  <p key={ticks.join(':')}>
                    {measure.format(lower)} – {measure.format(upper)}{' '}
                    {basis.quote.symbol} per {basis.base.symbol}
                  </p>
                ))}
                {!plan.positions.length && <p>No added liquidity.</p>}
              </details>
            </>
          )}
        </section>
      )}
    </>
  )
}
