import { useEffect, useState } from 'react'
import {
  amount,
  ceilings,
  snapshotMaxAgeMs,
} from '../../../packages/contracts/compile.ts'
import type {
  CompileResult,
  Failure,
  Plan,
  Snapshot,
  Study,
} from '../../../packages/contracts/compile.ts'
import { inventoryAt } from '../../../packages/contracts/geometry.ts'
import { editable, measure, signed } from './study.ts'

export function AmountField({
  label,
  value,
  unit,
  onChange,
  onBlur,
  disabled,
}: {
  label: string
  value: string
  unit?: string
  onChange: (value: string) => void
  onBlur?: () => void
  disabled?: boolean
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <span className="amount-field">
        <input
          name={label}
          value={value}
          disabled={disabled}
          inputMode="decimal"
          autoComplete="off"
          required
          maxLength={34}
          aria-invalid={!amount.safeParse(value).success || undefined}
          onChange={(event) => onChange(event.currentTarget.value)}
          onBlur={onBlur}
        />
        {unit && <span aria-hidden="true">{unit}</span>}
      </span>
    </label>
  )
}

export function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  disabled,
}: {
  label: string
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  disabled?: boolean
}) {
  const [draft, setDraft] = useState<string>()
  const [invalidEdit, setInvalidEdit] = useState(false)
  const field = draft ?? editable(value)
  const invalid =
    draft !== undefined &&
    (draft === '' ||
      !Number.isFinite(Number(draft)) ||
      (min !== undefined && Number(draft) < min) ||
      (max !== undefined && Number(draft) > max))
  return (
    <label className="field">
      <span>{label}</span>
      <span className="amount-field">
        <input
          name={label}
          type="number"
          step="any"
          min={min}
          max={max}
          disabled={disabled}
          value={field}
          onChange={(event) => {
            setDraft(event.currentTarget.value)
            setInvalidEdit(false)
          }}
          aria-invalid={invalid || invalidEdit || undefined}
          onBlur={() => {
            if (!invalid && draft !== undefined && Number(draft) !== value)
              onChange(Number(draft))
            setInvalidEdit(invalid)
            setDraft(undefined)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur()
          }}
        />
      </span>
      {invalidEdit && (
        <small className="field-error">
          Enter a value in the allowed range.
        </small>
      )}
    </label>
  )
}

export function Capacity({
  basis,
  depth,
  change,
  endEdit,
}: {
  basis: Snapshot
  depth: Study['depth']
  change: (depth: Study['depth'], key?: string) => void
  endEdit: () => void
}) {
  const quote = basis.quote.symbol
  const base = basis.base.symbol
  const limits = basis.domain
  return (
    <fieldset className="form-section checkpoints">
      <legend>Market capacity</legend>
      <label className="field">
        <span>Depth requirement</span>
        <select
          value={depth.kind}
          onChange={(event) => {
            const mode = event.currentTarget.value
            if (mode === 'band') {
              change({
                kind: 'band',
                lower: (limits[0] + basis.spot) / 2,
                upper: (limits[1] + basis.spot) / 2,
                minimum: 100,
              })
            } else if (mode === 'trade') {
              change({
                kind: 'trade',
                direction: 'quote',
                baseInput: '1',
                quoteInput: '1',
                maxMove: 2,
              })
            } else {
              change({ kind: 'none' })
            }
          }}
        >
          <option value="none">None</option>
          <option value="trade">Exact-input trade</option>
          <option value="band">Additional liquidity band</option>
        </select>
      </label>
      {depth.kind === 'trade' && (
        <>
          <label className="field">
            <span>Trade direction</span>
            <select
              value={depth.direction}
              onChange={(event) => {
                const direction = event.currentTarget.value
                if (
                  direction === 'base' ||
                  direction === 'quote' ||
                  direction === 'both'
                )
                  change({ ...depth, direction })
              }}
            >
              <option value="quote">{quote} in · price rises</option>
              <option value="base">{base} in · price falls</option>
              <option value="both">Both directions</option>
            </select>
          </label>
          {depth.direction !== 'quote' && (
            <AmountField
              label="Base input"
              value={depth.baseInput}
              unit={base}
              onChange={(value) =>
                change({ ...depth, baseInput: value }, 'base-input')
              }
              onBlur={endEdit}
            />
          )}
          {depth.direction !== 'base' && (
            <AmountField
              label="Quote input"
              value={depth.quoteInput}
              unit={quote}
              onChange={(value) =>
                change({ ...depth, quoteInput: value }, 'quote-input')
              }
              onBlur={endEdit}
            />
          )}
          <NumberField
            label="Maximum terminal price movement (%)"
            value={depth.maxMove}
            min={0.000001}
            max={99.999999}
            onChange={(value) => change({ ...depth, maxMove: value })}
          />
        </>
      )}
      {depth.kind === 'band' && (
        <>
          <div className="field-pair">
            <NumberField
              label="Band low"
              value={depth.lower}
              min={limits[0]}
              max={limits[1]}
              onChange={(value) => change({ ...depth, lower: value })}
            />
            <NumberField
              label="Band high"
              value={depth.upper}
              min={limits[0]}
              max={limits[1]}
              onChange={(value) => change({ ...depth, upper: value })}
            />
          </div>
          <NumberField
            label="Minimum added liquidity"
            value={depth.minimum}
            min={0}
            onChange={(value) => change({ ...depth, minimum: value })}
          />
        </>
      )}
    </fieldset>
  )
}

type CheckpointProps = {
  basis: Snapshot
  points: Study['checkpoints']
  plan?: Plan
  selected: string
  select: (id: string) => void
  edit: (
    id: string,
    change: Partial<Study['checkpoints'][number]>,
    key?: string,
  ) => void
  add: () => void
  remove: (id: string) => void
  endEdit: () => void
}

export function Checkpoints({
  basis,
  points,
  plan,
  selected,
  select,
  edit,
  add,
  remove,
  endEdit,
}: CheckpointProps) {
  const [message, setMessage] = useState('')
  return (
    <fieldset className="form-section checkpoints">
      <legend>Payoff checkpoints</legend>
      <table className="checkpoint-table">
        <thead>
          <tr>
            <th scope="col">Price</th>
            <th scope="col">Target</th>
            <th scope="col">Pin</th>
          </tr>
        </thead>
        <tbody>
          {[...points]
            .sort((a, b) => a.price - b.price)
            .map((point) => {
              const active = selected === point.id
              const achieved = plan?.checkpoints.find(
                ({ id }) => id === point.id,
              )
              return (
                <tr key={point.id} data-selected={active}>
                  <td>
                    <button
                      type="button"
                      className="point-select"
                      aria-pressed={active}
                      onClick={() => select(point.id)}
                      aria-label={`Edit checkpoint at ${measure.format(point.price)}`}
                    >
                      {measure.format(point.price)}
                    </button>
                  </td>
                  <td>
                    {point.target ? measure.format(Number(point.target)) : '—'}
                    {achieved && (
                      <span className="sr-only">
                        Compiled {measure.format(achieved.compiled)}. Difference{' '}
                        {signed.format(achieved.difference)}.
                      </span>
                    )}
                  </td>
                  <td>{point.pinned ? 'Pinned' : 'Soft'}</td>
                </tr>
              )
            })}
          <tr>
            <td>{measure.format(basis.spot)}</td>
            <td>Starting value</td>
            <td>Fixed</td>
          </tr>
        </tbody>
      </table>
      {points
        .filter(({ id }) => id === selected)
        .map((point) => {
          const achieved = plan?.checkpoints.find(({ id }) => id === point.id)
          return (
            <div key={point.id} className="point-editor">
              <div className="field-pair">
                <NumberField
                  label="Checkpoint price"
                  value={point.price}
                  min={basis.domain[0]}
                  max={basis.domain[1]}
                  disabled={point.pinned}
                  onChange={(price) => {
                    if (
                      price === basis.spot ||
                      points.some((p) => p.id !== point.id && p.price === price)
                    ) {
                      setMessage('This price already has a checkpoint.')
                      return
                    }
                    setMessage('')
                    edit(point.id, { price })
                  }}
                />
                <AmountField
                  label="Target payoff"
                  value={point.target}
                  unit={basis.quote.symbol}
                  disabled={point.pinned}
                  onChange={(target) =>
                    edit(point.id, { target }, point.id + '-target')
                  }
                  onBlur={endEdit}
                />
              </div>
              <label className="pin-label">
                <input
                  type="checkbox"
                  checked={point.pinned}
                  onChange={(event) =>
                    edit(point.id, { pinned: event.currentTarget.checked })
                  }
                />{' '}
                Pin checkpoint
              </label>
              {point.pinned && (
                <AmountField
                  label="Hard tolerance"
                  value={point.tolerance}
                  unit={basis.quote.symbol}
                  onChange={(tolerance) =>
                    edit(point.id, { tolerance }, point.id + '-tolerance')
                  }
                  onBlur={endEdit}
                />
              )}
              {achieved && (
                <p className="achieved">
                  Compiled{' '}
                  <strong>
                    {measure.format(achieved.compiled)} {basis.quote.symbol}
                  </strong>
                  <span> ({signed.format(achieved.difference)})</span>
                </p>
              )}
              <p className="field-error" aria-live="polite">
                {message}
              </p>
              <button
                type="button"
                className="quiet-action"
                onClick={() => remove(point.id)}
                disabled={point.pinned}
              >
                Remove checkpoint
              </button>
            </div>
          )
        })}
      <button
        type="button"
        className="quiet-action"
        disabled={points.length >= 12}
        onClick={add}
      >
        Add checkpoint
      </button>
    </fieldset>
  )
}

function statusLabel(problem: Failure) {
  if (problem.status === 'infeasible') return 'Infeasible'
  if (problem.category === 'unsupported') return 'Unavailable'
  if (problem.category === 'stale') return 'Stale snapshot'
  return 'Compiler unavailable'
}

export function Resolution({
  result,
  ceiling,
  change,
}: {
  result?: CompileResult
  ceiling: Study['ceiling']
  change: (value: Study['ceiling']) => void
}) {
  return (
    <section className="form-section resolution">
      <h2 id="resolution-title">Max positions</h2>
      <div className="detents" role="group" aria-labelledby="resolution-title">
        {ceilings.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={value === ceiling}
            onClick={() => change(value)}
          >
            {value}
          </button>
        ))}
      </div>
      <details>
        <summary>Compare ceilings</summary>
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">Ceiling</th>
              <th scope="col">Plan</th>
              <th scope="col">Max error</th>
            </tr>
          </thead>
          <tbody>
            {ceilings.map((value) => {
              const option = result?.alternatives[value]
              return (
                <tr key={value} data-selected={value === ceiling}>
                  <th scope="row">{value}</th>
                  <td>
                    {option?.status === 'compiled'
                      ? option.positions.length + ' used'
                      : option
                        ? statusLabel(option)
                        : 'Pending'}
                  </td>
                  <td>
                    {option?.status === 'compiled'
                      ? measure.format(option.maxError)
                      : '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        <p>Deployment cost estimate unavailable.</p>
      </details>
    </section>
  )
}

export function CompileStatus({
  active,
  plan,
  ceiling,
  validation,
  retry,
  pause,
}: {
  active?: Failure
  plan?: Plan
  ceiling: Study['ceiling']
  validation?: string
  retry: () => void
  pause: boolean
}) {
  const text = validation
    ? 'Check study inputs'
    : active
      ? statusLabel(active)
      : plan
        ? plan.positions.length
          ? `Compiled · ${plan.positions.length} of ${ceiling} allowed`
          : 'Compiled · No added liquidity'
        : pause
          ? 'Editing checkpoint'
          : 'Compiling study'
  return (
    <div className="compile-actions">
      <div
        className="compile-status"
        data-status={active?.status ?? (plan ? 'compiled' : undefined)}
        aria-live="polite"
        data-testid="compile-status"
      >
        <strong>{text}</strong>
        {(active || validation) && <p>{validation ?? active?.reason}</p>}
      </div>
      {active?.status === 'unavailable' &&
        active.category !== 'unsupported' &&
        active.category !== 'stale' && (
          <button className="quiet-action" type="button" onClick={retry}>
            Retry compiler
          </button>
        )}
    </div>
  )
}

export function Inventory({
  basis,
  plan,
  cursor,
}: {
  basis: Snapshot
  plan: Plan
  cursor: number
}) {
  const { insideBase, insideQuote, active, value } = inventoryAt(plan, cursor)
  const parts = [
    {
      name: 'Uncommitted quote',
      value: plan.freeQuote,
      token: basis.quote.symbol,
      share: plan.freeQuote,
      kind: 'quote',
    },
    {
      name: 'Uncommitted base',
      value: plan.freeBase,
      token: basis.base.symbol,
      share: plan.freeBase * cursor,
      kind: 'base',
    },
    {
      name: 'Quote inside LP',
      value: insideQuote,
      token: basis.quote.symbol,
      share: insideQuote,
      kind: 'quote inside',
    },
    {
      name: 'Base inside LP',
      value: insideBase,
      token: basis.base.symbol,
      share: insideBase * cursor,
      kind: 'base inside',
    },
  ]
  return (
    <section className="inventory" aria-labelledby="inventory-title">
      <div className="inline-controls">
        <div>
          <h2 id="inventory-title">Modeled inventory</h2>
          <p>
            At {measure.format(cursor)} {basis.quote.symbol} per{' '}
            {basis.base.symbol}
          </p>
        </div>
        <div className="inventory-value">
          <strong>
            {measure.format(value)} {basis.quote.symbol}
          </strong>
          <p>
            {active} active {active === 1 ? 'range' : 'ranges'}
          </p>
        </div>
      </div>
      {value > 0 && (
        <div className="composition" aria-hidden="true">
          {parts.map((part) => (
            <span
              key={part.name}
              className={part.kind}
              style={{ flexGrow: part.share }}
            />
          ))}
        </div>
      )}
      <table className="data-table">
        <tbody>
          {parts.map((part) => (
            <tr key={part.name}>
              <th scope="row">
                <span
                  className={`inventory-swatch ${part.kind}`}
                  aria-hidden="true"
                />
                {part.name}
              </th>
              <td>
                {measure.format(part.value)} {part.token}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        LP quote requires withdrawal to spend. Inventory conversion reverses as
        price returns through a range.
      </p>
    </section>
  )
}

export function PlanDetails({
  basis,
  plan,
  previous,
  result,
}: {
  basis: Snapshot
  plan: Plan
  previous?: Plan
  result: CompileResult
}) {
  const quote = basis.quote.symbol
  return (
    <>
      <dl className="result-bar">
        <div>
          <dt>Uncommitted quote</dt>
          <dd>
            {measure.format(plan.freeQuote)} <span>{quote}</span>
          </dd>
          {previous && (
            <small>
              {signed.format(plan.freeQuote - previous.freeQuote)} from prior
              study
            </small>
          )}
        </div>
        <div>
          <dt>Max checkpoint error</dt>
          <dd>
            {measure.format(plan.maxError)} <span>{quote}</span>
          </dd>
          {previous && (
            <small>
              {signed.format(plan.maxError - previous.maxError)} from prior
              study
            </small>
          )}
        </div>
        {plan.trades.length > 0 && (
          <div>
            <dt>Largest terminal movement</dt>
            <dd>
              {measure.format(Math.max(...plan.trades.map(({ move }) => move)))}{' '}
              <span>%</span>
            </dd>
          </div>
        )}
        {plan.bandMinimum !== null && (
          <div>
            <dt>Minimum added in band</dt>
            <dd>{measure.format(plan.bandMinimum)}</dd>
          </div>
        )}
      </dl>
      <details className="plan-details">
        <summary>Allocation and model details</summary>
        {plan.positions.length > 0 && (
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Price range</th>
                <th scope="col">Liquidity</th>
                <th scope="col">Integer commitments</th>
              </tr>
            </thead>
            <tbody>
              {plan.positions.map((range) => (
                <tr key={range.ticks.join(':')}>
                  <th scope="row">
                    {measure.format(range.lower)} –{' '}
                    {measure.format(range.upper)}
                  </th>
                  <td>{measure.format(range.liquidity)}</td>
                  <td>
                    {range.baseRaw} raw {basis.base.symbol}
                    <br />
                    {range.quoteRaw} raw {quote}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {plan.trades.length > 0 && (
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Modeled exact input</th>
                <th scope="col">Terminal price</th>
                <th scope="col">Average price</th>
                <th scope="col">Input fee</th>
              </tr>
            </thead>
            <tbody>
              {plan.trades.map((trade) => {
                const input =
                  trade.direction === 'base' ? basis.base.symbol : quote
                return (
                  <tr key={trade.direction}>
                    <th scope="row">
                      {measure.format(trade.input)} {input}
                    </th>
                    <td>
                      {measure.format(trade.terminal)} (
                      {measure.format(trade.move)}%)
                    </td>
                    <td>
                      {trade.averagePrice === null
                        ? 'Unavailable'
                        : measure.format(trade.averagePrice)}
                    </td>
                    <td>
                      {measure.format(trade.fee)} {input}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        {plan.trades.map((trade) => (
          <p key={trade.direction}>
            {trade.direction === 'base' ? basis.base.symbol : quote} capacity to
            movement limit · {measure.format(trade.existingCapacity)} existing +{' '}
            {measure.format(trade.proposedCapacity)} added, after fees.
          </p>
        ))}
        <p>
          {result.candidates.length} tick-aligned candidate ranges ·{' '}
          {result.solveMs} ms · Plan <code>{plan.planId}</code>
        </p>
        <p>
          Continuous fit error {measure.format(plan.continuousError)} {quote}.
          Principal uses static positions and excludes accrued fees and gas.
        </p>
      </details>
    </>
  )
}

export function useSnapshotAge(basis: Snapshot) {
  const [expired, setExpired] = useState<string>()
  useEffect(() => {
    if (!basis.observedAt) return
    const id = setTimeout(
      () => setExpired(basis.id),
      Math.max(0, Date.parse(basis.observedAt) + snapshotMaxAgeMs - Date.now()),
    )
    return () => clearTimeout(id)
  }, [basis.id, basis.observedAt])
  return expired === basis.id
}
