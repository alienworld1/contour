import { useEffect, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { scaleLinear } from 'd3-scale'
import { holdValue } from '../../../packages/contracts/compile.ts'
import type {
  Plan,
  Snapshot,
  Study,
} from '../../../packages/contracts/compile.ts'
import { inventoryAt } from '../../../packages/contracts/geometry.ts'
import type { Wall } from '../../../packages/contracts/geometry.ts'
import { compact, editable, measure } from './study.ts'
import { NumberField } from './mandate.tsx'
import type { Overlay } from './committee.tsx'

type Props = {
  basis: Snapshot
  study: Study
  plan?: Plan
  overlays?: Overlay[]
  stale: boolean
  wall?: Wall
  selected: string
  cursor: number
  onDrag: (id: string, value: string) => void
  onDragState: (dragging: boolean) => void
  onSelect: (id: string) => void
  onScrub: (price: number) => void
}

export function Plots({
  basis,
  study,
  plan,
  overlays = [],
  stale,
  wall,
  selected,
  cursor,
  onDrag,
  onDragState,
  onSelect,
  onScrub,
}: Props) {
  const canvas = useRef<HTMLDivElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const drag = useRef<{
    id: string
    initial: number
    from: number
    valueAt: (y: number) => number
  } | null>(null)
  const ruler = useRef<number | null>(null)
  const [width, setWidth] = useState(720)
  const small = width < 510
  const height = small ? 260 : 328
  const bottom = height - 21
  const left = small ? 52 : 70
  const right = width - 28
  const price = scaleLinear(basis.domain, [left, right]).clamp(true)
  const priceTicks = price.ticks(small ? 4 : 7)
  const anchor = holdValue(basis, basis.spot)
  const points = study.checkpoints.filter(
    (point) =>
      basis.domain[0] <= point.price &&
      point.price <= basis.domain[1] &&
      point.target !== '' &&
      Number.isFinite(Number(point.target)) &&
      Number(point.target) >= 0,
  )
  const requested = [
    ...points.map((p) => ({
      price: p.price,
      value: wall?.id === p.id ? wall.limit : Number(p.target),
    })),
    { price: basis.spot, value: anchor },
  ].sort((a, b) => a.price - b.price)
  const values = [
    ...requested.map((p) => p.value),
    ...basis.domain.map((p) => holdValue(basis, p)),
    ...(plan?.curve.map((p) => p.compiled) ?? []),
    ...overlays.flatMap(({ plan }) =>
      plan.curve.map(({ compiled }) => compiled),
    ),
    ...(wall ? [wall.attempted] : []),
  ]
  const pad = Math.max(
    (Math.max(...values) - Math.min(...values)) * 0.06,
    anchor * 0.004,
    0.000_001,
  )
  const value = scaleLinear(
    [Math.min(...values) - pad, Math.max(...values) + pad],
    [bottom, 21],
  ).nice(5)
  const prices = [
    ...new Set([
      ...basis.domain,
      ...(basis.existing ?? []).flatMap((r) => [r.lower, r.upper]),
      ...(plan?.proposed ?? []).flatMap((r) => [r.lower, r.upper]),
      ...overlays.flatMap(({ plan }) =>
        plan.proposed.flatMap(({ lower, upper }) => [lower, upper]),
      ),
    ]),
  ].sort((a, b) => a - b)
  const slices = prices.slice(0, -1).map((start, i) => {
    const existing =
      basis.existing?.find((r) => r.lower <= start && start < r.upper)
        ?.liquidity ?? 0
    const added =
      plan?.proposed.find((r) => r.lower <= start && start < r.upper)
        ?.liquidity ?? 0
    const compared = overlays.map(
      ({ plan }) =>
        plan.proposed.find(
          ({ lower, upper }) => lower <= start && start < upper,
        )?.liquidity ?? 0,
    )
    return { start, end: prices[i + 1], existing, added, compared }
  })
  const depth = scaleLinear(
    [
      0,
      Math.max(
        1,
        ...slices.map((r) => r.existing + Math.max(r.added, ...r.compared)),
      ),
    ],
    [98, 16],
  )
  const inventory = plan && !stale ? inventoryAt(plan, cursor) : null
  const quote = basis.quote.symbol
  const unit = quote + ' per ' + basis.base.symbol
  function payoffLine(allocation: Plan) {
    return allocation.curve
      .map(
        (p) => `${price(p.price).toFixed(2)},${value(p.compiled).toFixed(2)}`,
      )
      .join(' ')
  }
  function overlayLegend() {
    return overlays.map((layer, index) => (
      <li key={layer.plan.planId}>
        <span
          aria-hidden="true"
          className={`legend-line overlay-line ${layer.style}${index ? ' comparison' : ''}`}
        />
        {layer.label} · {layer.plan.planId.slice(0, 6)}
      </li>
    ))
  }

  useEffect(() => {
    const node = canvas.current
    if (!node) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(180, Math.round(entry.contentRect.width)))
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  function moveDrag(event: PointerEvent<SVGSVGElement>) {
    const active = drag.current
    if (!active) return
    const next = Math.min(
      999_999_999_999_999,
      Math.max(
        0,
        active.initial +
          active.valueAt(event.clientY) -
          active.valueAt(active.from),
      ),
    )
    onDrag(active.id, editable(next))
  }

  function endDrag() {
    if (!drag.current) return
    drag.current = null
    onDragState(false)
  }

  function scrub(event: PointerEvent<SVGRectElement>) {
    const bounds = event.currentTarget.getBoundingClientRect()
    const normalized = (event.clientX - bounds.left) / bounds.width
    onScrub(price.invert(left + normalized * (right - left)))
  }

  return (
    <div className="plot-sheet" ref={canvas}>
      <figure aria-labelledby="payoff-heading">
        <figcaption className="plot-caption">
          <div>
            <h2 id="payoff-heading">Payoff</h2>
            <p>Principal · {quote} · Excludes fees and gas</p>
          </div>
          <ul className="legend" aria-label="Payoff lines">
            <li>
              <span className="legend-line hold" /> Hold assets
            </li>
            <li>
              <span className="legend-line request" /> Requested
            </li>
            {plan && !overlays.length && (
              <li>
                <span className="legend-line compiled" />
                {stale ? 'Previous result · updating' : 'Compiled principal'}
              </li>
            )}
            {overlayLegend()}
            {wall && (
              <li>
                <span className="legend-line attempted" /> Attempted target
              </li>
            )}
          </ul>
        </figcaption>
        <svg
          ref={svg}
          className="plot"
          width="100%"
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label="Payoff plot. Use the checkpoint fields for exact edits."
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
        >
          <defs>
            <pattern
              id="wall-hatch"
              width="5"
              height="5"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(40)"
            >
              <path d="M 0 0 V 5" className="wall-mark" />
            </pattern>
          </defs>
          {priceTicks.map((p) => (
            <line
              key={p}
              className="grid-line"
              x1={price(p)}
              x2={price(p)}
              y1="15"
              y2={bottom}
            />
          ))}
          {value.ticks(5).map((y) => (
            <g key={y}>
              <line
                className="grid-line"
                x1={left}
                x2={right}
                y1={value(y)}
                y2={value(y)}
              />
              <text
                className="axis-text"
                x={left - 8}
                y={value(y)}
                dy="0.33em"
                textAnchor="end"
              >
                {compact.format(y)}
              </text>
            </g>
          ))}
          <path className="plot-axis" d={`M${left},15V${bottom}H${right}`} />
          <line
            className="spot-guide"
            x1={price(basis.spot)}
            x2={price(basis.spot)}
            y1="18"
            y2={bottom}
          />
          <text
            className="anchor-label"
            x={price(basis.spot) - 6}
            y="16"
            textAnchor="end"
          >
            Pool price
          </text>
          <polyline
            className="hold-line"
            points={basis.domain
              .map((p) => `${price(p)},${value(holdValue(basis, p))}`)
              .join(' ')}
          />
          {plan && !overlays.length && (
            <polyline
              data-testid="compiled-curve"
              className={`compiled-line${stale ? ' previous' : ''}`}
              points={payoffLine(plan)}
            />
          )}
          {overlays.map((layer, index) => (
            <polyline
              key={layer.plan.planId}
              data-testid="committee-payoff-overlay"
              className={`overlay-line ${layer.style}${index ? ' comparison' : ''}`}
              points={payoffLine(layer.plan)}
            />
          ))}
          <line
            className="cursor-line"
            x1={price(cursor)}
            x2={price(cursor)}
            y1="18"
            y2={bottom}
          />
          {inventory && (
            <circle
              className="cursor-dot"
              cx={price(cursor)}
              cy={value(inventory.value)}
              r="4"
            />
          )}
          <g className="request-geometry">
            <polyline
              points={requested
                .map((p) => `${price(p.price)},${value(p.value)}`)
                .join(' ')}
            />
            {points.map((point) => {
              const x = price(point.price)
              const y = value(
                wall?.id === point.id ? wall.limit : Number(point.target),
              )
              return (
                <g
                  key={point.id}
                  className={`checkpoint-handle${point.pinned ? ' pinned' : ''}`}
                  data-testid={`handle-${point.id}`}
                  onPointerDown={(event) => {
                    onSelect(point.id)
                    if (point.pinned || !svg.current || event.button !== 0)
                      return
                    event.preventDefault()
                    const bounds = svg.current.getBoundingClientRect()
                    svg.current.setPointerCapture(event.pointerId)
                    drag.current = {
                      id: point.id,
                      initial: Number(point.target),
                      from: event.clientY,
                      valueAt: (y) =>
                        value.invert(
                          ((y - bounds.top) * height) / bounds.height,
                        ),
                    }
                    onDragState(true)
                  }}
                >
                  <circle cx={x} cy={y} r="13" className="handle-hit" />
                  {point.pinned ? (
                    <rect
                      x={x - 4}
                      y={y - 4}
                      width="8"
                      height="8"
                      transform={`rotate(45 ${x} ${y})`}
                      className="target-point exact"
                    />
                  ) : (
                    <circle
                      cx={x}
                      cy={y}
                      r={selected === point.id ? 6 : 4.5}
                      className="target-point"
                    />
                  )}
                </g>
              )
            })}
          </g>
          {wall && (
            <g className="wall-geometry" aria-hidden="true">
              <rect
                x={price(wall.price) - 4}
                y={Math.min(value(wall.limit), value(wall.attempted))}
                width="8"
                height={Math.abs(value(wall.limit) - value(wall.attempted))}
                fill="url(#wall-hatch)"
              />
              {wall.guides.map((guide) => (
                <path
                  key={guide.price}
                  className="wall-guide"
                  d={`M${price(guide.price)},${value(guide.value)} L${price(wall.price)},${value(wall.limit)}`}
                />
              ))}
              <path
                className="wall-mark"
                d={`M${price(wall.price) - 10},${value(wall.limit)}h20`}
              />
              <circle
                data-testid="attempted-target"
                className="wall-ghost"
                cx={price(wall.price)}
                cy={value(wall.attempted)}
                r="5"
              />
            </g>
          )}
          <rect
            className="anchor-point"
            x={price(basis.spot) - 4}
            y={value(anchor) - 4}
            width="8"
            height="8"
          />
          <text
            className="anchor-label"
            x={price(basis.spot) + 8}
            y={value(anchor) + 16}
          >
            Starting value
          </text>
        </svg>
      </figure>
      <figure className="liquidity-figure">
        <figcaption className="plot-caption">
          <div>
            <h2>Liquidity cross-section</h2>
            <p>Active liquidity · normalized units</p>
          </div>
          <ul className="legend">
            {basis.existing && (
              <li>
                <span className="legend-block existing" /> Existing pool
              </li>
            )}
            {plan && !overlays.length && (
              <li>
                <span className="legend-block added" />
                {stale ? 'Previous addition' : 'Proposed addition'}
              </li>
            )}
            {overlayLegend()}
          </ul>
        </figcaption>
        <svg
          className="plot"
          width="100%"
          height="128"
          viewBox={`0 0 ${width} 128`}
          role="img"
          aria-label="Pool and added active liquidity by price"
        >
          {priceTicks.map((p) => (
            <g key={p}>
              <line
                className="grid-line"
                x1={price(p)}
                x2={price(p)}
                y1="12"
                y2="99"
              />
              <text
                className="axis-text"
                x={price(p)}
                y="119"
                textAnchor="middle"
              >
                {compact.format(p)}
              </text>
            </g>
          ))}
          {depth.ticks(3).map((level) => (
            <text
              key={level}
              className="axis-text"
              x={left - 8}
              y={depth(level) + 3}
              textAnchor="end"
            >
              {compact.format(level)}
            </text>
          ))}
          <path className="plot-axis" d={`M${left},12V98H${right}`} />
          {slices.map((r) => (
            <g key={r.start}>
              {r.existing > 0 && (
                <rect
                  className="liquidity-existing"
                  x={price(r.start)}
                  y={depth(r.existing)}
                  width={price(r.end) - price(r.start)}
                  height={98 - depth(r.existing)}
                />
              )}
              {r.added > 0 && !overlays.length && (
                <rect
                  className={`range-area${stale ? ' previous' : ''}`}
                  x={price(r.start)}
                  y={depth(r.existing + r.added)}
                  width={price(r.end) - price(r.start)}
                  height={depth(r.existing) - depth(r.existing + r.added)}
                />
              )}
            </g>
          ))}
          {overlays.map((layer, index) => {
            const shape = slices
              .map(
                ({ start, end, existing, compared }, slice) =>
                  `${slice === 0 ? 'M' : 'L'}${price(start)},${depth(existing + compared[index])}H${price(end)}`,
              )
              .join('')
            return (
              <path
                key={layer.plan.planId}
                d={shape}
                data-testid="committee-liquidity-overlay"
                className={`overlay-line ${layer.style}${index ? ' comparison' : ''}`}
              />
            )
          })}
          {study.depth.kind === 'band' &&
            study.depth.lower < study.depth.upper && (
              <rect
                className="depth-guide"
                x={price(study.depth.lower)}
                y="12"
                width={price(study.depth.upper) - price(study.depth.lower)}
                height="86"
              />
            )}
          {study.depth.kind === 'trade' &&
            (['base', 'quote'] as const)
              .filter(
                (d) =>
                  study.depth.kind === 'trade' &&
                  (study.depth.direction === d ||
                    study.depth.direction === 'both'),
              )
              .map((d) => {
                const move =
                  study.depth.kind === 'trade' ? study.depth.maxMove : 0
                const x = price(
                  basis.spot * (1 + (d === 'quote' ? move : -move) / 100),
                )
                return (
                  <line
                    key={d}
                    className="depth-guide"
                    x1={x}
                    x2={x}
                    y1="12"
                    y2="98"
                  />
                )
              })}
          <line
            className="spot-guide"
            x1={price(basis.spot)}
            x2={price(basis.spot)}
            y1="12"
            y2="98"
          />
          <line
            className="cursor-line"
            x1={price(cursor)}
            x2={price(cursor)}
            y1="12"
            y2="98"
          />
          <rect
            className="price-ruler"
            x={left}
            y="13"
            width={right - left}
            height="115"
            fill="transparent"
            onPointerDown={(event) => {
              ruler.current = event.pointerId
              event.currentTarget.setPointerCapture(event.pointerId)
              scrub(event)
            }}
            onPointerMove={(event) => {
              if (ruler.current === event.pointerId) scrub(event)
            }}
            onLostPointerCapture={() => {
              ruler.current = null
            }}
          />
        </svg>
        <p className="plot-note section-inset">
          Price · {unit}
          {!basis.existing ? ' · Existing liquidity unavailable' : ''}
        </p>
      </figure>
      <section className="scrubber section-inset" aria-label="Price Scrubber">
        <div className="inline-controls">
          <label htmlFor="price-scrubber">
            Hypothetical price <strong>{measure.format(cursor)}</strong> {unit}
          </label>
          <button type="button" onClick={() => onScrub(basis.spot)}>
            Reset to pool price
          </button>
        </div>
        <input
          id="price-scrubber"
          type="range"
          min={basis.domain[0]}
          max={basis.domain[1]}
          step={(basis.domain[1] - basis.domain[0]) / 600}
          value={cursor}
          aria-valuetext={`${measure.format(cursor)} ${unit}`}
          onChange={(event) => onScrub(event.currentTarget.valueAsNumber)}
          onKeyDown={(event) => {
            if (
              !event.shiftKey ||
              !['ArrowLeft', 'ArrowDown', 'ArrowUp', 'ArrowRight'].includes(
                event.key,
              )
            )
              return
            event.preventDefault()
            const sign =
              event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 1
            onScrub(cursor + (sign * (basis.domain[1] - basis.domain[0])) / 60)
          }}
        />
        <div className="exact-price">
          <NumberField
            label="Exact price"
            key={basis.id + ':' + cursor}
            value={cursor}
            min={basis.domain[0]}
            max={basis.domain[1]}
            onChange={onScrub}
          />
        </div>
      </section>
    </div>
  )
}
