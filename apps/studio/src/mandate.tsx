import { useEffect, useRef, useState } from 'react'
import { formatUnits } from 'viem'
import {
  amount,
  ceilings,
  snapshotMaxAgeMs,
  tokenAmount,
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
import { HelpTip } from './onboarding.tsx'
import { PinIcon, PinOffIcon, PlusIcon, TrashIcon } from './icons.tsx'

function formatTokenRaw(raw: string, decimals: number) {
  const num = Number(formatUnits(BigInt(raw), decimals))
  if (num === 0) return '0'
  if (num < 0.0001) return num.toExponential(2)
  return new Intl.NumberFormat('en', { maximumFractionDigits: 6 }).format(num)
}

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

export function ReserveControl({
  basis,
  value,
  onChange,
  onEndEdit,
  highlighted,
}: {
  basis: Snapshot
  value: string
  onChange: (value: string) => void
  onEndEdit: () => void
  highlighted?: boolean
}) {
  const quote = basis.quote.symbol
  const maxQuote = tokenAmount(basis.quote)
  const numeric = Number.isFinite(Number(value))
    ? Math.min(maxQuote, Math.max(0, Number(value)))
    : 0
  return (
    <div
      className="form-section has-help"
      id="studio-reserve"
      data-guide-highlight={highlighted || undefined}
    >
      <span className="section-help-anchor">
        <HelpTip
          topic="Cash reserve outside LP"
          body="Cash kept completely outside LP positions so it stays free to spend no matter where the price moves."
        />
      </span>
      <AmountField
        label="Quote reserve minimum"
        value={value}
        unit={quote}
        onChange={onChange}
        onBlur={onEndEdit}
      />
      {maxQuote > 0 && (
        <div className="reserve-slider-row">
          <input
            type="range"
            aria-label="Quote reserve slider"
            min={0}
            max={maxQuote}
            step={maxQuote / 200}
            value={numeric}
            onChange={(event) =>
              onChange(
                editable(
                  Number(event.currentTarget.valueAsNumber.toPrecision(5)),
                ),
              )
            }
            onPointerUp={onEndEdit}
            onKeyUp={onEndEdit}
          />
          <span className="reserve-pct">
            {Math.round((numeric / maxQuote) * 100)}% free
          </span>
        </div>
      )}
    </div>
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
    <fieldset className="form-section checkpoints has-help">
      <legend>Market capacity</legend>
      <span className="section-help-anchor">
        <HelpTip
          topic="Market capacity"
          body="Optional market-depth rule: cap how much a swap of a given size moves the pool price, or require minimum liquidity inside a price band."
        />
      </span>
      <label className="field">
        <span>Depth requirement</span>
        <select
          value={depth.kind}
          onChange={(event) => {
            const mode = event.currentTarget.value
            if (mode === 'band') {
              change({
                kind: 'band',
                lower: Number(((limits[0] + basis.spot) / 2).toPrecision(6)),
                upper: Number(((limits[1] + basis.spot) / 2).toPrecision(6)),
                minimum:
                  basis.market === 'example'
                    ? 100
                    : Math.max(
                        1,
                        Math.round(
                          (basis.existing?.[0]?.liquidity ?? 100) * 0.25,
                        ),
                      ),
              })
            } else if (mode === 'trade') {
              const quoteBal = tokenAmount(basis.quote)
              const baseBal = tokenAmount(basis.base)
              const frac = basis.market === 'example' ? 0.05 : 0.015
              change({
                kind: 'trade',
                direction: 'both',
                baseInput: editable(
                  Number(Math.max(0.0001, baseBal * frac).toPrecision(4)),
                ),
                quoteInput: editable(
                  Number(Math.max(1, quoteBal * frac).toPrecision(4)),
                ),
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
              <option value="quote">{quote} in (price rises)</option>
              <option value="base">{base} in (price falls)</option>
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
  const fieldsetRef = useRef<HTMLFieldSetElement>(null)
  const justAddedRef = useRef(false)

  useEffect(() => {
    if (!justAddedRef.current) return
    justAddedRef.current = false
    fieldsetRef.current
      ?.querySelector<HTMLInputElement>('input[name="Checkpoint price"]')
      ?.focus()
  }, [selected, points.length])

  return (
    <fieldset className="form-section checkpoints has-help" ref={fieldsetRef}>
      <legend>Payoff checkpoints</legend>
      <span className="section-help-anchor">
        <HelpTip
          topic="Payoff checkpoints"
          body="Price points where you set a desired portfolio value. Soft points are targets the compiler approximates; Pinned points are hard constraints."
        />
      </span>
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
                  <td>
                    <span
                      className={`pin-pill${point.pinned ? ' pinned' : ''}`}
                    >
                      {point.pinned ? (
                        <>
                          <PinIcon size={12} /> Pinned
                        </>
                      ) : (
                        'Soft'
                      )}
                    </span>
                  </td>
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
              <div className="point-editor-actions">
                <label className="pin-label">
                  <input
                    type="checkbox"
                    checked={point.pinned}
                    onChange={(event) =>
                      edit(point.id, { pinned: event.currentTarget.checked })
                    }
                  />
                  {point.pinned ? (
                    <PinIcon size={14} />
                  ) : (
                    <PinOffIcon size={14} />
                  )}
                  Pin checkpoint
                </label>
                <button
                  type="button"
                  className="quiet-action icon-action"
                  onClick={() => remove(point.id)}
                  disabled={point.pinned}
                >
                  <TrashIcon size={14} />
                  Remove checkpoint
                </button>
              </div>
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
              {message && (
                <p className="field-error" aria-live="polite">
                  {message}
                </p>
              )}
            </div>
          )
        })}
      <button
        type="button"
        className="quiet-action icon-action"
        disabled={points.length >= 12}
        onClick={() => {
          justAddedRef.current = true
          add()
        }}
      >
        <PlusIcon size={14} />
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
  inline = false,
}: {
  result?: CompileResult
  ceiling: Study['ceiling']
  change: (value: Study['ceiling']) => void
  inline?: boolean
}) {
  return (
    <div className={inline ? 'resolution-inline' : 'form-section resolution'}>
      <span id="resolution-title" className="resolution-label">
        Max positions
      </span>
      <HelpTip
        topic="Max positions"
        align="left"
        body="Maximum number of LP ranges (0–3). Zero holds all tokens outside the pool. More ranges fit your curve closer but cost more gas to mint."
      />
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
      <details className="compare-ceilings">
        <summary>Compare ceilings</summary>
        <div className="compare-popover">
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
        </div>
      </details>
    </div>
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
  const primaryText = validation
    ? 'Check study inputs'
    : pause
      ? 'Editing checkpoint'
      : active
        ? statusLabel(active)
        : plan
          ? 'Compiled'
          : 'Compiling study'
  const secondaryText =
    !validation && !pause && !active && plan
      ? plan.positions.length
        ? `${plan.positions.length} of ${ceiling} allowed`
        : 'No added liquidity'
      : undefined
  return (
    <div className="compile-actions">
      <div
        className="compile-status"
        data-status={active?.status ?? (plan ? 'compiled' : undefined)}
        aria-live="polite"
        data-testid="compile-status"
      >
        <div className="compile-status-line">
          <span className="status-dot" aria-hidden="true" />
          <strong>{primaryText}</strong>
          {secondaryText && (
            <>
              {' '}
              <span className="compile-meta">{secondaryText}</span>
            </>
          )}
        </div>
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
  highlighted,
}: {
  basis: Snapshot
  plan: Plan
  cursor: number
  highlighted?: boolean
}) {
  const { insideBase, insideQuote, active, value } = inventoryAt(plan, cursor)
  const parts = [
    {
      name: 'Uncommitted quote',
      group: 'Free to spend',
      value: plan.freeQuote,
      token: basis.quote.symbol,
      share: plan.freeQuote,
      kind: 'quote',
    },
    {
      name: 'Uncommitted base',
      group: 'Free to spend',
      value: plan.freeBase,
      token: basis.base.symbol,
      share: plan.freeBase * cursor,
      kind: 'base',
    },
    {
      name: 'Quote inside LP',
      group: 'Withdrawal required',
      value: insideQuote,
      token: basis.quote.symbol,
      share: insideQuote,
      kind: 'quote inside',
    },
    {
      name: 'Base inside LP',
      group: 'Withdrawal required',
      value: insideBase,
      token: basis.base.symbol,
      share: insideBase * cursor,
      kind: 'base inside',
    },
  ]
  return (
    <section
      className="inventory"
      aria-labelledby="inventory-title"
      data-guide-highlight={highlighted || undefined}
    >
      <div className="inline-controls">
        <div>
          <div className="heading-with-help">
            <h2 id="inventory-title">Modeled inventory</h2>
            <HelpTip
              topic="Modeled inventory"
              align="left"
              body="Splits your portfolio at the selected hypothetical price into free wallet tokens versus tokens inside LP positions, which require withdrawal to spend."
            />
          </div>
          <p>
            At hypothetical price {measure.format(cursor)} {basis.quote.symbol}{' '}
            per {basis.base.symbol}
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
      <div className="swatch-legend" aria-hidden="true">
        <span>
          <i className="inventory-swatch quote" /> Free to spend
        </span>
        <span>
          <i className="inventory-swatch quote inside" /> Inside LP (withdrawal
          required)
        </span>
      </div>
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
      <p>Conversion reverses if price returns through an active range.</p>
    </section>
  )
}

export function PlanDetails({
  basis,
  plan,
  result,
}: {
  basis: Snapshot
  plan: Plan
  previous?: Plan
  result: CompileResult
}) {
  const quote = basis.quote.symbol
  return (
    <details className="plan-details">
      <summary>
        <span>Compiler math &amp; exact commitments</span>
        <span className="summary-meta mono">{result.solveMs} ms</span>
        <span className="summary-meta mono">
          {result.candidates.length} candidates
        </span>
      </summary>
      {plan.positions.length > 0 && (
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">Price range</th>
              <th scope="col">Liquidity</th>
              <th scope="col">Commitments</th>
            </tr>
          </thead>
          <tbody>
            {plan.positions.map((range) => (
              <tr key={range.ticks.join(':')}>
                <th scope="row">
                  {measure.format(range.lower)} – {measure.format(range.upper)}
                  <br />
                  <small className="raw-subtext">
                    ticks {range.ticks[0]}..{range.ticks[1]}
                  </small>
                </th>
                <td>{measure.format(range.liquidity)}</td>
                <td>
                  {formatTokenRaw(range.baseRaw, basis.base.decimals)}{' '}
                  {basis.base.symbol} +{' '}
                  {formatTokenRaw(range.quoteRaw, basis.quote.decimals)} {quote}
                  <br />
                  <small className="raw-subtext">
                    {range.baseRaw} / {range.quoteRaw} raw
                  </small>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <dl className="plan-meta-grid">
        {plan.trades.map((trade) => (
          <div key={trade.direction}>
            <dt>
              {trade.direction === 'base' ? basis.base.symbol : quote} capacity
              to limit
            </dt>
            <dd>
              {measure.format(trade.existingCapacity)} existing +{' '}
              {measure.format(trade.proposedCapacity)} added (after fees)
            </dd>
          </div>
        ))}
        <div>
          <dt>Continuous fit error</dt>
          <dd>
            {measure.format(plan.continuousError)} {quote}
          </dd>
        </div>
        <div>
          <dt>Plan reference</dt>
          <dd>
            <code>{plan.planId}</code>
          </dd>
        </div>
      </dl>
      <p className="field-note">
        Principal uses static positions and excludes accrued fees and gas.
      </p>
    </details>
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
