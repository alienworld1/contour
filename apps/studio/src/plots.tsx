import { useEffect, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { scaleLinear } from 'd3-scale'
import { formatUnits } from 'viem'
import { holdValue } from '../../../packages/contracts/compile.ts'
import type {
  Failure,
  Plan,
  Snapshot,
  Study,
} from '../../../packages/contracts/compile.ts'
import { inventoryAt } from '../../../packages/contracts/geometry.ts'
import type { Wall } from '../../../packages/contracts/geometry.ts'
import { compact, editable, measure, signed } from './study.ts'
import { NumberField } from './mandate.tsx'
import { HelpTip, PlanSummary } from './onboarding.tsx'
import type { GuideHighlight } from './onboarding.tsx'
import type { Overlay } from './committee.tsx'
import { PinIcon, PlusIcon, WarningIcon } from './icons.tsx'

export type RecoveryAction =
  | { kind: 'reserve'; reserve: string }
  | { kind: 'maxMove'; maxMove: number }
  | { kind: 'bandMinimum'; minimum: number }
  | { kind: 'ceiling'; ceiling: 0 | 1 | 2 | 3 }

type Props = {
  basis: Snapshot
  study: Study
  plan?: Plan
  overlays?: Overlay[]
  stale: boolean
  readOnly?: boolean
  wall?: Wall
  problem?: Failure
  selected: string
  cursor: number
  addMode?: boolean
  guideHighlight?: GuideHighlight
  highlightedRange?: number | null
  onHighlightRange?: (index: number | null) => void
  onDrag: (id: string, value: string) => void
  onDragState: (dragging: boolean) => void
  onSelect: (id: string) => void
  onScrub: (price: number) => void
  onAddAt?: (price: number, target: number) => void
  onUseWallLimit?: () => void
  onEditWallPins?: () => void
  onApplyRecovery?: (action: RecoveryAction) => void
}

function formatRaw(raw: string, decimals: number) {
  const num = Number(formatUnits(BigInt(raw), decimals))
  if (num === 0) return '0'
  if (num < 0.0001) return num.toExponential(2)
  return new Intl.NumberFormat('en', { maximumFractionDigits: 4 }).format(num)
}

export function Plots({
  basis,
  study,
  plan,
  overlays = [],
  stale,
  readOnly = false,
  wall,
  problem,
  selected,
  cursor,
  addMode = false,
  guideHighlight = null,
  highlightedRange = null,
  onHighlightRange,
  onDrag,
  onDragState,
  onSelect,
  onScrub,
  onAddAt,
  onUseWallLimit,
  onEditWallPins,
  onApplyRecovery,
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
  const payoffScrub = useRef<number | null>(null)
  const [width, setWidth] = useState(720)
  const [hoveredPoint, setHoveredPoint] = useState<string | null>(null)
  const [hoveredLane, setHoveredLane] = useState<number | null>(null)
  const [hoverPos, setHoverPos] = useState<{
    price: number
    value: number
  } | null>(null)
  const small = width < 510
  const height = small ? 248 : 316
  const bottom = height - 22
  const top = 18
  const left = small ? 52 : 70
  const right = width - 26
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
    (Math.max(...values) - Math.min(...values)) * 0.08,
    anchor * 0.006,
    0.000_001,
  )
  const value = scaleLinear(
    [Math.max(0, Math.min(...values) - pad), Math.max(...values) + pad],
    [bottom, top],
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
    [96, 16],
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

  function payoffArea(allocation: Plan) {
    if (allocation.curve.length < 2) return ''
    const first = allocation.curve[0]
    const last = allocation.curve[allocation.curve.length - 1]
    const pts = allocation.curve
      .map(
        (p) => `${price(p.price).toFixed(2)},${value(p.compiled).toFixed(2)}`,
      )
      .join(' ')
    return `${price(first.price).toFixed(2)},${bottom} ${pts} ${price(last.price).toFixed(2)},${bottom}`
  }

  function overlayLegend() {
    return overlays.map((layer, index) => (
      <li key={layer.plan.planId}>
        <span
          aria-hidden="true"
          className={`legend-line overlay-line ${layer.style}${index ? ' comparison' : ''}`}
        />
        <span>{layer.label}</span>
        <code className="plan-code">{layer.plan.planId.slice(0, 6)}</code>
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

  function svgCoords(clientX: number, clientY: number) {
    if (!svg.current) return null
    const bounds = svg.current.getBoundingClientRect()
    const sx = ((clientX - bounds.left) * width) / bounds.width
    const sy = ((clientY - bounds.top) * height) / bounds.height
    return {
      sx,
      sy,
      price: price.invert(Math.min(right, Math.max(left, sx))),
      value: Math.max(0, value.invert(Math.min(bottom, Math.max(top, sy)))),
    }
  }

  function moveDrag(event: PointerEvent<SVGSVGElement>) {
    const coords = svgCoords(event.clientX, event.clientY)
    if (coords && addMode)
      setHoverPos({ price: coords.price, value: coords.value })
    else if (hoverPos) setHoverPos(null)

    const active = drag.current
    if (active) {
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
      return
    }
    if (payoffScrub.current === event.pointerId && coords) {
      onScrub(coords.price)
    }
  }

  function endDrag() {
    if (drag.current) {
      drag.current = null
      onDragState(false)
    }
    payoffScrub.current = null
  }

  function scrub(event: PointerEvent<SVGRectElement>) {
    const bounds = event.currentTarget.getBoundingClientRect()
    const normalized = (event.clientX - bounds.left) / bounds.width
    onScrub(price.invert(left + normalized * (right - left)))
  }

  const activePointId = hoveredPoint ?? (drag.current?.id || selected)
  const inspectedPoint = points.find((p) => p.id === activePointId)
  const inspectedCompiled = inspectedPoint
    ? plan?.checkpoints.find((c) => c.id === inspectedPoint.id)
    : undefined
  const activePositions = plan && !overlays.length ? plan.positions : []
  const activeLane = highlightedRange ?? hoveredLane
  const highlighted =
    activeLane !== null ? activePositions[activeLane] : undefined
  const wallPolygon = (() => {
    if (!wall) return null
    const b = wall.boundary ?? {
      p1: Math.max(
        basis.domain[0],
        wall.price - (basis.domain[1] - basis.domain[0]) * 0.25,
      ),
      v1: wall.limit,
      p2: Math.min(
        basis.domain[1],
        wall.price + (basis.domain[1] - basis.domain[0]) * 0.25,
      ),
      v2: wall.limit,
    }
    const x1 = price(Math.min(b.p1, b.p2))
    const x2 = price(Math.max(b.p1, b.p2))
    const vStart = b.p1 <= b.p2 ? b.v1 : b.v2
    const vEnd = b.p1 <= b.p2 ? b.v2 : b.v1
    const y1 = value(vStart)
    const y2 = value(vEnd)
    const edgeY = wall.side === 'maximum' ? top : bottom
    return {
      line: `M${x1.toFixed(2)},${y1.toFixed(2)} L${x2.toFixed(2)},${y2.toFixed(2)}`,
      area: `${x1.toFixed(2)},${y1.toFixed(2)} ${x2.toFixed(2)},${y2.toFixed(2)} ${x2.toFixed(2)},${edgeY} ${x1.toFixed(2)},${edgeY}`,
    }
  })()

  const wallCalloutPos = wall
    ? {
        xPct: Math.min(
          64,
          Math.max(
            4,
            ((price(wall.price) - left) / Math.max(1, right - left)) * 100,
          ),
        ),
        placeRight: price(wall.price) < (left + right) / 2,
        yPx: Math.min(bottom - 70, Math.max(top + 8, value(wall.limit) - 18)),
      }
    : null

  const tradeInfeasible =
    problem?.status === 'infeasible' &&
    (problem.category === 'liquidity' || problem.category === 'assets')

  const spotGuideLabelX =
    price(basis.spot) > right - 88
      ? price(basis.spot) - 6
      : price(basis.spot) + 6
  const spotGuideAnchor = price(basis.spot) > right - 88 ? 'end' : 'start'
  const spotDiffPct =
    ((cursor - basis.spot) / Math.max(1e-12, basis.spot)) * 100
  const showSpotDelta =
    Math.abs(cursor - basis.spot) > Math.max(1e-9, basis.spot * 0.002)
  const scenarios = [-25, -10, 10, 25]
    .map((pct) => ({
      pct,
      label: `${pct > 0 ? '+' : ''}${pct}%`,
      price: Number((basis.spot * (1 + pct / 100)).toPrecision(6)),
    }))
    .filter((s) => s.price >= basis.domain[0] && s.price <= basis.domain[1])

  return (
    <div className="plot-sheet" ref={canvas}>
      <figure
        id="studio-payoff"
        aria-labelledby="payoff-heading"
        className="payoff-figure"
        data-guide-highlight={guideHighlight === 'payoff' || undefined}
      >
        <figcaption className="plot-caption">
          <div>
            <div className="heading-with-help">
              <h2 id="payoff-heading">
                Payoff
                {addMode && (
                  <span className="mode-badge">
                    Click plot to add checkpoint
                  </span>
                )}
              </h2>
              <HelpTip
                topic="Payoff"
                align="left"
                body="Shows your modeled portfolio value across prices (solid line) versus simply holding your tokens (dashed line). Providing liquidity makes the curve concave: you hold more quote if price rises and more base if price falls."
              />
            </div>
            <p className="meta-row">
              <span>Portfolio value in {quote}</span>
              <span className="meta-muted">Excludes fees and gas</span>
            </p>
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
                {stale ? 'Previous (updating)' : 'Compiled'}
              </li>
            )}
            {overlayLegend()}
            {wall && (
              <li>
                <span className="legend-line attempted" /> Wall limit
              </li>
            )}
          </ul>
        </figcaption>
        <div className="payoff-stage">
          <svg
            ref={svg}
            className={`plot${addMode ? ' add-mode' : ''}`}
            width="100%"
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label="Payoff plot. Drag handles vertically, click background to scrub price, or use checkpoint fields."
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onPointerLeave={() => {
              setHoverPos(null)
              setHoveredPoint(null)
            }}
            onLostPointerCapture={endDrag}
          >
            <defs>
              <clipPath id="payoff-clip">
                <rect
                  x={left}
                  y={top}
                  width={Math.max(1, right - left)}
                  height={Math.max(1, bottom - top)}
                />
              </clipPath>
              <pattern
                id="wall-hatch"
                width="6"
                height="6"
                patternUnits="userSpaceOnUse"
                patternTransform="rotate(42)"
              >
                <path d="M 0 0 V 6" className="wall-hatch-stroke" />
              </pattern>
            </defs>
            {priceTicks.map((p) => (
              <line
                key={p}
                className="grid-line"
                x1={price(p)}
                x2={price(p)}
                y1={top}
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
            <path
              className="plot-axis"
              d={`M${left},${top}V${bottom}H${right}`}
            />
            {highlighted && (
              <rect
                className="range-highlight-band"
                x={price(highlighted.lower)}
                y={top}
                width={Math.max(
                  2,
                  price(highlighted.upper) - price(highlighted.lower),
                )}
                height={bottom - top}
              />
            )}
            <rect
              className="payoff-scrub-hit"
              x={left}
              y={top}
              width={Math.max(1, right - left)}
              height={Math.max(1, bottom - top)}
              fill="transparent"
              onPointerDown={(event) => {
                if (event.button !== 0 || !svg.current) return
                const coords = svgCoords(event.clientX, event.clientY)
                if (!coords) return
                if (addMode && onAddAt) {
                  onAddAt(coords.price, coords.value)
                  return
                }
                payoffScrub.current = event.pointerId
                svg.current.setPointerCapture(event.pointerId)
                onScrub(coords.price)
              }}
            />
            <line
              className="spot-guide"
              x1={price(basis.spot)}
              x2={price(basis.spot)}
              y1={top}
              y2={bottom}
            />
            <text
              className="anchor-label"
              x={spotGuideLabelX}
              y={top + 11}
              textAnchor={spotGuideAnchor}
            >
              Pool price
            </text>
            <polyline
              className="hold-line"
              clipPath="url(#payoff-clip)"
              points={basis.domain
                .map((p) => `${price(p)},${value(holdValue(basis, p))}`)
                .join(' ')}
            />
            <text
              className="curve-tag"
              x={right - 6}
              y={Math.max(
                top + 14,
                Math.min(
                  bottom - 8,
                  value(holdValue(basis, basis.domain[1])) - 7,
                ),
              )}
              textAnchor="end"
            >
              Hold
            </text>
            {plan && !overlays.length && (
              <g clipPath="url(#payoff-clip)">
                <polygon
                  className={`compiled-wash${stale ? ' previous' : ''}`}
                  points={payoffArea(plan)}
                />
                <polyline
                  data-testid="compiled-curve"
                  className={`compiled-line${stale ? ' previous' : ''}`}
                  points={payoffLine(plan)}
                />
              </g>
            )}
            {overlays.map((layer, index) => (
              <polyline
                key={layer.plan.planId}
                clipPath="url(#payoff-clip)"
                data-testid="committee-payoff-overlay"
                className={`overlay-line ${layer.style}${index ? ' comparison' : ''}`}
                points={payoffLine(layer.plan)}
              />
            ))}
            <line
              className="cursor-line"
              x1={price(cursor)}
              x2={price(cursor)}
              y1={top}
              y2={bottom}
            />
            {inventory && (
              <circle
                className="cursor-dot"
                cx={price(cursor)}
                cy={value(inventory.value)}
                r="4.5"
              />
            )}
            {Math.abs(cursor - basis.spot) > 1e-9 &&
              (() => {
                const pillX = Math.min(
                  right - 32,
                  Math.max(left + 32, price(cursor)),
                )
                return (
                  <g className="cursor-pill" aria-hidden="true">
                    <rect
                      x={pillX - 32}
                      y={bottom - 18}
                      width="64"
                      height="16"
                      rx="3"
                    />
                    <text x={pillX} y={bottom - 6.5} textAnchor="middle">
                      {measure.format(Number(cursor.toPrecision(4)))}
                    </text>
                  </g>
                )
              })()}
            {addMode && hoverPos && (
              <g className="add-preview" aria-hidden="true">
                <line
                  x1={price(hoverPos.price)}
                  x2={price(hoverPos.price)}
                  y1={top}
                  y2={bottom}
                />
                <line
                  x1={left}
                  x2={right}
                  y1={value(hoverPos.value)}
                  y2={value(hoverPos.value)}
                />
                <circle
                  cx={price(hoverPos.price)}
                  cy={value(hoverPos.value)}
                  r="5"
                />
              </g>
            )}
            {wall && wallPolygon && (
              <g
                className="wall-geometry"
                aria-hidden="true"
                clipPath="url(#payoff-clip)"
              >
                <polygon points={wallPolygon.area} fill="url(#wall-hatch)" />
                <path className="wall-bound" d={wallPolygon.line} />
                {wall.guides.map((guide) => (
                  <path
                    key={guide.price}
                    className="wall-guide"
                    d={`M${price(guide.price)},${value(guide.value)} L${price(wall.price)},${value(wall.limit)}`}
                  />
                ))}
                <line
                  className="wall-guide"
                  x1={price(wall.price)}
                  x2={price(wall.price)}
                  y1={value(wall.limit)}
                  y2={value(wall.attempted)}
                />
                <path
                  className="wall-mark"
                  d={`M${price(wall.price) - 14},${value(wall.limit)}h28`}
                />
                <circle
                  data-testid="attempted-target"
                  className="wall-ghost"
                  cx={price(wall.price)}
                  cy={value(wall.attempted)}
                  r="5.5"
                />
              </g>
            )}
            <g className="request-geometry">
              <polyline
                clipPath="url(#payoff-clip)"
                points={requested
                  .map((p) => `${price(p.price)},${value(p.value)}`)
                  .join(' ')}
              />
              {points.map((point) => {
                const x = price(point.price)
                const y = value(
                  wall?.id === point.id ? wall.limit : Number(point.target),
                )
                const isSelected = selected === point.id
                return (
                  <g
                    key={point.id}
                    className={`checkpoint-handle${point.pinned ? ' pinned' : ''}${wall?.id === point.id ? ' walled' : ''}`}
                    data-testid={`handle-${point.id}`}
                    onPointerEnter={() => setHoveredPoint(point.id)}
                    onPointerLeave={() =>
                      setHoveredPoint((cur) => (cur === point.id ? null : cur))
                    }
                    onPointerDown={(event) => {
                      onSelect(point.id)
                      if (
                        readOnly ||
                        point.pinned ||
                        !svg.current ||
                        event.button !== 0
                      )
                        return
                      event.preventDefault()
                      event.stopPropagation()
                      const bounds = svg.current.getBoundingClientRect()
                      svg.current.setPointerCapture(event.pointerId)
                      drag.current = {
                        id: point.id,
                        initial: Number(point.target),
                        from: event.clientY,
                        valueAt: (cy) =>
                          value.invert(
                            ((cy - bounds.top) * height) / bounds.height,
                          ),
                      }
                      onDragState(true)
                    }}
                  >
                    <circle cx={x} cy={y} r="14" className="handle-hit" />
                    {point.pinned ? (
                      <rect
                        x={x - 4.5}
                        y={y - 4.5}
                        width="9"
                        height="9"
                        transform={`rotate(45 ${x} ${y})`}
                        className={`target-point exact${isSelected ? ' active' : ''}`}
                      />
                    ) : (
                      <>
                        <circle
                          cx={x}
                          cy={y}
                          r={isSelected ? 6.5 : 5}
                          className={`target-point${isSelected ? ' active' : ''}`}
                        />
                        <circle
                          cx={x}
                          cy={y}
                          r="11"
                          className="handle-halo"
                          pointerEvents="none"
                        />
                      </>
                    )}
                  </g>
                )
              })}
            </g>
            <rect
              className="anchor-point"
              x={price(basis.spot) - 4.5}
              y={value(anchor) - 4.5}
              width="9"
              height="9"
            />
            <text
              className="anchor-label"
              x={price(basis.spot) + 9}
              y={Math.min(bottom - 8, value(anchor) + 15)}
            >
              Starting value
            </text>
          </svg>
          {inspectedPoint && !wall && (
            <div className="point-hud" aria-hidden="true">
              <span>
                @ {measure.format(inspectedPoint.price)} {quote}/
                {basis.base.symbol}
              </span>
              <strong>
                Target {measure.format(Number(inspectedPoint.target))} {quote}
              </strong>
              {inspectedCompiled && (
                <span>
                  Compiled {measure.format(inspectedCompiled.compiled)} (
                  {signed.format(inspectedCompiled.difference)})
                </span>
              )}
              <span>
                (
                {signed.format(
                  (inspectedCompiled?.compiled ??
                    Number(inspectedPoint.target)) -
                    holdValue(basis, inspectedPoint.price),
                )}{' '}
                vs hold)
              </span>
              {inspectedPoint.pinned ? (
                <span className="hud-pin">
                  <PinIcon size={12} /> Pinned
                </span>
              ) : (
                !readOnly && (
                  <span className="hud-hint">
                    Drag hollow dots ↕ to reshape
                  </span>
                )
              )}
            </div>
          )}
          {wall && wallCalloutPos && (
            <div
              className="wall-callout"
              role="region"
              aria-label="The Wall"
              style={{
                top: `${wallCalloutPos.yPx}px`,
                ...(wallCalloutPos.placeRight
                  ? { left: `calc(${wallCalloutPos.xPct}% + 22px)` }
                  : { right: `calc(${100 - wallCalloutPos.xPct}% + 12px)` }),
              }}
            >
              <div className="wall-callout-head">
                <WarningIcon size={15} />
                <strong>{wall.rule} limit</strong>
              </div>
              <p>
                {wall.rule} sets a {wall.side} of{' '}
                <strong>
                  {measure.format(wall.limit)} {quote}
                </strong>{' '}
                at price {measure.format(wall.price)}. Attempted{' '}
                {measure.format(wall.attempted)} {quote} (
                {measure.format(Math.abs(wall.attempted - wall.limit))} {quote}{' '}
                {wall.side === 'maximum' ? 'above' : 'below'} the limit).
              </p>
              {wall.guides.length > 0 && (
                <p className="wall-guides-note">
                  Reference checkpoints at{' '}
                  {wall.guides
                    .map((p) => measure.format(p.price))
                    .join(' and ')}
                  .
                </p>
              )}
              <div className="toolbar-buttons">
                {onUseWallLimit && (
                  <button
                    type="button"
                    className="quiet-action primary-action"
                    onClick={onUseWallLimit}
                  >
                    Use limit
                  </button>
                )}
                {onEditWallPins &&
                  wall.guides.some((guide) => guide.price !== basis.spot) && (
                    <button
                      type="button"
                      className="quiet-action"
                      onClick={onEditWallPins}
                    >
                      Edit pinned checkpoints
                    </button>
                  )}
              </div>
            </div>
          )}
        </div>
      </figure>

      <PlanSummary basis={basis} plan={plan} cursor={cursor} stale={stale} />

      <figure className="liquidity-figure">
        <figcaption className="plot-caption">
          <div>
            <div className="heading-with-help">
              <h2>Liquidity cross-section</h2>
              <HelpTip
                topic="Liquidity cross-section"
                align="left"
                body="Shows active liquidity across prices. Gray is existing pool depth; blue is your proposed positions stacked on top."
              />
            </div>
            <p className="meta-row">
              <span>Active pool and added depth</span>
            </p>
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
          height="122"
          viewBox={`0 0 ${width} 122`}
          role="img"
          aria-label="Pool and added active liquidity by price"
        >
          {highlighted && (
            <rect
              className="range-highlight-band"
              x={price(highlighted.lower)}
              y="12"
              width={Math.max(
                2,
                price(highlighted.upper) - price(highlighted.lower),
              )}
              height="84"
            />
          )}
          {priceTicks.map((p) => (
            <g key={p}>
              <line
                className="grid-line"
                x1={price(p)}
                x2={price(p)}
                y1="12"
                y2="96"
              />
              <text
                className="axis-text"
                x={price(p)}
                y="113"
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
          <path className="plot-axis" d={`M${left},12V96H${right}`} />
          {slices.map((r) => (
            <g key={r.start}>
              {r.existing > 0 && (
                <rect
                  className="liquidity-existing"
                  x={price(r.start)}
                  y={depth(r.existing)}
                  width={Math.max(0.5, price(r.end) - price(r.start))}
                  height={96 - depth(r.existing)}
                />
              )}
              {r.added > 0 && !overlays.length && (
                <rect
                  className={`range-area${stale ? ' previous' : ''}`}
                  x={price(r.start)}
                  y={depth(r.existing + r.added)}
                  width={Math.max(0.5, price(r.end) - price(r.start))}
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
                className={`depth-guide${tradeInfeasible ? ' wall-band' : ''}`}
                x={price(study.depth.lower)}
                y="12"
                width={price(study.depth.upper) - price(study.depth.lower)}
                height="84"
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
                const targetPrice =
                  basis.spot * (1 + (d === 'quote' ? move : -move) / 100)
                const x1 = Math.min(price(basis.spot), price(targetPrice))
                const x2 = Math.max(price(basis.spot), price(targetPrice))
                return (
                  <g key={d}>
                    {tradeInfeasible && (
                      <rect
                        className="depth-wall-fill"
                        x={x1}
                        y="12"
                        width={Math.max(2, x2 - x1)}
                        height="84"
                      />
                    )}
                    <line
                      className={`depth-guide${tradeInfeasible ? ' wall-band' : ''}`}
                      x1={price(targetPrice)}
                      x2={price(targetPrice)}
                      y1="12"
                      y2="96"
                    />
                  </g>
                )
              })}
          <line
            className="spot-guide"
            x1={price(basis.spot)}
            x2={price(basis.spot)}
            y1="12"
            y2="96"
          />
          <line
            className="cursor-line"
            x1={price(cursor)}
            x2={price(cursor)}
            y1="12"
            y2="96"
          />
          <rect
            className="price-ruler"
            x={left}
            y="12"
            width={Math.max(1, right - left)}
            height="108"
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
        <p className="plot-note meta-row">
          <span>Price ({unit})</span>
          {!basis.existing && (
            <span className="meta-warn">Existing pool depth unavailable</span>
          )}
        </p>
      </figure>

      {activePositions.length > 0 && (
        <section className="range-lanes" aria-label="Compiled LP ranges">
          <div className="lanes-head">
            <span>Compiled ranges ({activePositions.length})</span>
            <span className="meta-muted">Select to highlight</span>
          </div>
          {activePositions.map((pos, idx) => {
            const x1 = price(pos.lower)
            const x2 = price(pos.upper)
            const pctLeft = ((x1 - left) / Math.max(1, right - left)) * 100
            const pctWidth = Math.max(
              1.5,
              ((x2 - x1) / Math.max(1, right - left)) * 100,
            )
            const isActive = pos.lower <= cursor && cursor < pos.upper
            const baseHuman = formatRaw(pos.baseRaw, basis.base.decimals)
            const quoteHuman = formatRaw(pos.quoteRaw, basis.quote.decimals)
            return (
              <button
                key={pos.ticks.join(':')}
                type="button"
                className={`range-lane${activeLane === idx ? ' highlighted' : ''}${isActive ? ' active-at-cursor' : ''}`}
                aria-pressed={highlightedRange === idx}
                onMouseEnter={() => setHoveredLane(idx)}
                onMouseLeave={() => setHoveredLane(null)}
                onFocus={() => setHoveredLane(idx)}
                onBlur={() => setHoveredLane(null)}
                onClick={() =>
                  onHighlightRange?.(highlightedRange === idx ? null : idx)
                }
              >
                <span className="lane-bounds">
                  <span className="lane-index">#{idx + 1}</span>{' '}
                  <span className="mono">
                    {measure.format(pos.lower)}–{measure.format(pos.upper)}
                  </span>
                </span>
                <span className="lane-track" aria-hidden="true">
                  <span
                    className="lane-bar"
                    style={{
                      left: `${Math.max(0, Math.min(98, pctLeft))}%`,
                      width: `${Math.min(100 - Math.max(0, pctLeft), pctWidth)}%`,
                    }}
                  />
                </span>
                <span className="lane-meta">
                  <span className="mono">
                    {baseHuman} {basis.base.symbol} + {quoteHuman} {quote}
                  </span>
                  {isActive && (
                    <>
                      {' '}
                      <em className="lane-active-tag">In range</em>
                    </>
                  )}
                </span>
              </button>
            )
          })}
        </section>
      )}

      {plan && !overlays.length && plan.trades.length > 0 && (
        <section className="impact-strip" aria-label="Swap price impact">
          <div className="lanes-head">
            <span>
              Swap impact ({basis.feePpm ? basis.feePpm / 10000 : 0}% fee)
            </span>
            <span className="meta-muted">
              Without LP vs with compiled positions
            </span>
          </div>
          <div className="impact-grid">
            {plan.trades.map((trade) => {
              const holdMove = trade.holdMove ?? null
              const scaleMax = Math.max(
                trade.move,
                holdMove ?? trade.move,
                0.01,
              )
              const holdPct =
                holdMove !== null
                  ? Math.min(100, (holdMove / scaleMax) * 100)
                  : 100
              const lpPct = Math.max(
                4,
                Math.min(100, (trade.move / scaleMax) * 100),
              )
              const inputSymbol =
                trade.direction === 'base' ? basis.base.symbol : quote
              return (
                <div key={trade.direction} className="impact-card">
                  <div className="impact-title">
                    <strong>
                      {measure.format(trade.input)} {inputSymbol} swap
                    </strong>
                    <span className="meta-row">
                      <span>
                        Avg{' '}
                        {trade.averagePrice === null
                          ? '—'
                          : measure.format(trade.averagePrice)}
                      </span>
                      <span>
                        Fee {measure.format(trade.fee)} {inputSymbol}
                      </span>
                    </span>
                  </div>
                  <div className="impact-bars">
                    <div className="impact-row">
                      <span>Without LP</span>
                      <div className="impact-meter">
                        <div
                          className="impact-fill before"
                          style={{ width: `${holdPct}%` }}
                        />
                      </div>
                      <strong>
                        {holdMove !== null
                          ? `${measure.format(holdMove)}%`
                          : '> domain'}
                      </strong>
                    </div>
                    <div className="impact-row">
                      <span>With LP</span>
                      <div className="impact-meter">
                        <div
                          className="impact-fill after"
                          style={{ width: `${lpPct}%` }}
                        />
                      </div>
                      <strong>{measure.format(trade.move)}%</strong>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {problem && problem.status === 'infeasible' && !wall && (
        <section
          className="wall-banner section-inset"
          aria-label="Constraint wall"
        >
          <div className="wall-callout-head">
            <WarningIcon size={16} />
            <strong>
              {problem.category === 'assets'
                ? 'Wallet / reserve limit'
                : problem.category === 'liquidity'
                  ? 'Market capacity wall'
                  : problem.category === 'resolution'
                    ? 'Position ceiling wall'
                    : problem.category === 'rounding'
                      ? 'Tick & integer rounding wall'
                      : 'Geometry wall'}
            </strong>
          </div>
          <p>{problem.reason}</p>
          {problem.diagnosis && onApplyRecovery && (
            <div className="toolbar-buttons">
              {problem.diagnosis.maxReserveQuote !== undefined && (
                <button
                  type="button"
                  className="quiet-action primary-action"
                  onClick={() =>
                    onApplyRecovery({
                      kind: 'reserve',
                      reserve: editable(problem.diagnosis!.maxReserveQuote!),
                    })
                  }
                >
                  Lower reserve to{' '}
                  {measure.format(problem.diagnosis.maxReserveQuote)} {quote}
                </button>
              )}
              {problem.diagnosis.achievableMovePct !== undefined && (
                <button
                  type="button"
                  className="quiet-action primary-action"
                  onClick={() =>
                    onApplyRecovery({
                      kind: 'maxMove',
                      maxMove: problem.diagnosis!.achievableMovePct!,
                    })
                  }
                >
                  Try {problem.diagnosis.achievableMovePct}% max move
                </button>
              )}
              {problem.diagnosis.achievableBandLiquidity !== undefined && (
                <button
                  type="button"
                  className="quiet-action primary-action"
                  onClick={() =>
                    onApplyRecovery({
                      kind: 'bandMinimum',
                      minimum: Math.floor(
                        problem.diagnosis!.achievableBandLiquidity!,
                      ),
                    })
                  }
                >
                  Try band minimum{' '}
                  {measure.format(
                    Math.floor(problem.diagnosis.achievableBandLiquidity),
                  )}
                </button>
              )}
              {problem.diagnosis.minCeilingNeeded !== undefined && (
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() =>
                    onApplyRecovery({
                      kind: 'ceiling',
                      ceiling: problem.diagnosis!.minCeilingNeeded!,
                    })
                  }
                >
                  Allow {problem.diagnosis.minCeilingNeeded} positions
                </button>
              )}
            </div>
          )}
        </section>
      )}

      <section
        id="studio-scrubber"
        className="scrubber section-inset"
        aria-label="Price Scrubber"
        data-guide-highlight={guideHighlight === 'scrubber' || undefined}
      >
        <div className="inline-controls">
          <label htmlFor="price-scrubber">
            Hypothetical price <strong>{measure.format(cursor)}</strong> {unit}
            {showSpotDelta && (
              <span className="scrubber-delta">
                {' '}
                ({signed.format(Number(spotDiffPct.toFixed(1)))}% vs pool)
              </span>
            )}
          </label>
          <div className="inline-controls">
            {addMode && (
              <span className="scrubber-hint">
                <PlusIcon size={13} /> Click Payoff plot to place checkpoint
              </span>
            )}
            {scenarios.length > 0 && (
              <div
                className="scenario-chips"
                role="group"
                aria-label="Quick price scenarios"
              >
                {scenarios.map((item) => (
                  <button
                    key={item.pct}
                    type="button"
                    className="scenario-chip"
                    aria-pressed={
                      Math.abs(cursor - item.price) <=
                      Math.max(1e-9, item.price * 0.002)
                    }
                    onClick={() => onScrub(item.price)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              className="quiet-action"
              onClick={() => onScrub(basis.spot)}
            >
              Reset to pool price
            </button>
          </div>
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
