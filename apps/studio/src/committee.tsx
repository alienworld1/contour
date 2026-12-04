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
    inputs.join(' and ') + ' exact input · movement ≤ ' + depth.maxMove + '%'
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
      <h3>Inferred · confirm</h3>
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
            {point.target} {basis.quote.symbol} at {point.price}
            {point.pinned
              ? ' · Required, tolerance ' + point.tolerance
              : ' · Soft target'}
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
      <p>
        Extra error allowed to favor another objective or use fewer positions.
        An unchanged allocation must fit within this amount.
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

function RoleMark({ style }: { style: Overlay['style'] }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="24"
      height="24"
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
  const points = run.plans.map((p) => ({
    plan: p,
    depth: marketMetric(p, basis.spot),
  }))
  const x = scaleLinear(
    [0, Math.max(1e-12, ...points.map(({ plan }) => plan.maxError))],
    [50, 282],
  ).nice()
  const y = scaleLinear(
    [0, Math.max(1e-12, ...points.map(({ depth }) => depth))],
    [121, 17],
  ).nice()
  return (
    <figure className="decision-plot">
      <figcaption>
        {metricLabel} ·{' '}
        {run.request.design.depth.kind === 'trade'
          ? 'less movement is better'
          : 'higher is deeper'}
      </figcaption>
      <svg
        viewBox="0 0 304 164"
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
              x1={50}
              x2={282}
              y1={y(value)}
              y2={y(value)}
            />
            <text
              className="axis-text"
              textAnchor="end"
              x={44}
              y={y(value) + 3}
            >
              {compact.format(value)}
            </text>
          </g>
        ))}
        <path className="plot-axis" d="M50 17V121H282" />
        {x.ticks(3).map((value) => (
          <text
            key={value}
            className="axis-text"
            textAnchor="middle"
            x={x(value)}
            y={136}
          >
            {compact.format(value)}
          </text>
        ))}
        <text className="axis-text" textAnchor="middle" x={166} y={153}>
          Max error ({basis.quote.symbol})
        </text>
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
                  : overlayFor(run, plan).label}{' '}
                · {measure.format(plan.maxError)} {basis.quote.symbol},{' '}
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
                <rect x="-3" y="-3" width="6" height="6" />
              ) : style === 'maker' ? (
                <rect x="-4" y="-2" width="8" height="4" />
              ) : (
                <circle r="3" />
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

export function CommitteeResults({
  run,
  stale,
  active,
  comparison,
  select,
  compare,
  clarify,
  walletReview,
}: {
  run: CommitteeRun
  stale: boolean
  active?: string
  comparison?: string
  select: (id: string) => void
  compare: (id: string | undefined) => void
  clarify: (field: string) => void
  walletReview: boolean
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
        <ol aria-label="Committee stages">
          {runStages.map((stage) => {
            const recorded = run.events.some((entry) => entry.stage === stage)
            return (
              <li key={stage} data-stage={recorded ? 'recorded' : 'pending'}>
                {stage}
                {!running && !recorded ? ' · Skipped' : ''}
              </li>
            )
          })}
        </ol>
        <p role="status">
          {stale
            ? 'The mandate or snapshot changed. Reconvene for a current decision.'
            : latest?.detail || 'Starting Committee.'}
        </p>
        {run.events.length > 0 && (
          <details>
            <summary>Session activity</summary>
            <ol>
              {run.events.map(({ at, stage, detail }, index) => (
                <li key={at + index}>
                  <strong>{stage}</strong> · {detail}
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
          </div>
          {decidedPlan ? (
            <>
              <p>
                {measure.format(decidedPlan.maxError)} {basis.quote.symbol} max
                error · {measure.format(decidedPlan.freeQuote)}{' '}
                {basis.quote.symbol} free · {decidedPlan.positions.length}{' '}
                positions
              </p>
              <p>
                {metricLabel} ·{' '}
                {measure.format(marketMetric(decidedPlan, basis.spot))}
              </p>
              <details>
                <summary>Chair’s note</summary>
                <p>{result.explanation}</p>
              </details>
            </>
          ) : (
            <p>{result.explanation}</p>
          )}
          {run.request.preferences.priority && (
            <p>
              Priority · {objectiveLabels[run.request.preferences.priority]}
            </p>
          )}
          {'planId' in result && (
            <p>
              Decision plan <code>{result.planId.slice(0, 6)}</code>
              {result.kind === 'SELECT' && walletReview && !stale
                ? ' · Review exact terms before signing'
                : ''}
            </p>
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
                <article key={proposal.role + proposal.version}>
                  <div className="committee-role">
                    <RoleMark
                      style={proposal.role === 'CFO' ? 'cfo' : 'maker'}
                    />
                    <h3>
                      {proposal.role} ·{' '}
                      {proposal.version === 1 ? 'Original' : 'Revision'}
                    </h3>
                  </div>
                  <p>
                    {objectiveLabels[proposal.objective]} · {proposal.rationale}
                  </p>
                  <p>
                    {measure.format(allocation.maxError)} {basis.quote.symbol}{' '}
                    error · {measure.format(allocation.freeQuote)}{' '}
                    {basis.quote.symbol} free · {allocation.positions.length}{' '}
                    positions
                  </p>
                  <p>
                    {metricLabel} ·{' '}
                    {measure.format(marketMetric(allocation, basis.spot))}
                  </p>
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
            <details>
              <summary>Challenges</summary>
              <ul>
                {run.challenges.map(({ role, targetId, reason, revision }) => (
                  <li key={role}>
                    {role} on <code>{targetId.slice(0, 6)}</code> · {reason}{' '}
                    Requested{' '}
                    {objectiveLabels[revision.objective].toLowerCase()} at
                    ceiling {revision.ceiling}.
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}
      {run.plans.length > 0 && (
        <section className="form-section committee-comparison">
          <p>
            {depthLabel(run.request.design.depth, basis)} · {basis.reference}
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
              className="quiet-action"
              onClick={() => downloadEvaluation(run)}
            >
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
                        {overlayFor(run, option).label} ·{' '}
                        {option.planId.slice(0, 6)}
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
