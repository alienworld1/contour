import { useEffect, useRef, useState } from 'react'
import { scaleLinear } from 'd3-scale'
import {
  example,
  exampleHoldValue,
} from '../../../packages/contracts/compile.ts'
import type {
  CompileRequest,
  CompileResult,
} from '../../../packages/contracts/compile.ts'

type Compiled = Extract<CompileResult, { status: 'compiled' }>

const measurement = new Intl.NumberFormat('en', { maximumFractionDigits: 2 })

export function Plots({
  draft,
  result,
  infeasible,
}: {
  draft: CompileRequest
  result: Compiled | undefined
  infeasible: boolean
}) {
  const canvas = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(720)
  const compact = width < 510
  const height = compact ? 292 : 348
  const bottom = height - 18
  const left = compact ? 56 : 68
  const right = width - 26
  const spot = Number(example.spotPrice)
  const start = exampleHoldValue(spot)
  const price = scaleLinear(example.domain, [left, right])
  const priceTicks = compact
    ? [70, 85, 100, 115, 130]
    : [70, 80, 90, 100, 110, 120, 130]
  const draftPoints = example.checkpointPrices.map(
    (checkpointPrice, index) => ({
      price: checkpointPrice,
      value: draft.checkpoints[index]?.target
        ? Number(draft.checkpoints[index].target)
        : NaN,
      exact: draft.checkpoints[index]?.exact ?? false,
    }),
  )
  const validTargets = draftPoints.filter(
    ({ value }) => Number.isFinite(value) && value >= 0,
  )
  const requested = [...validTargets, { price: spot, value: start }].sort(
    (a, b) => a.price - b.price,
  )
  const visibleValues = [
    ...requested.map(({ value }) => value),
    ...example.domain.map(exampleHoldValue),
    ...(result?.curve.map(({ compiled }) => compiled) ?? []),
  ]
  const value = scaleLinear(
    [Math.min(...visibleValues) - 180, Math.max(...visibleValues) + 180],
    [bottom, 20],
  ).nice(5)
  const position = result?.position
  const hold = example.domain
    .map((p) => [price(p), value(exampleHoldValue(p))].join(','))
    .join(' ')

  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.round(entry.contentRect.width))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return (
    <div className="plot-sheet" ref={canvas}>
      <figure aria-labelledby="payoff-heading">
        <figcaption className="plot-caption">
          <div>
            <h2 id="payoff-heading">Payoff</h2>
            <p>Portfolio value · QUOTE</p>
          </div>
          <ul className="legend" aria-label="Payoff lines">
            <li>
              <span className="legend-line hold" /> Hold assets
            </li>
            <li>
              <span
                className={
                  'legend-line request' + (infeasible ? ' attempted' : '')
                }
              />{' '}
              {infeasible ? 'Attempted target' : 'Requested target'}
            </li>
            {result && (
              <li>
                <span className="legend-line compiled" /> Compiled principal
              </li>
            )}
          </ul>
        </figcaption>
        <svg
          className="plot"
          width="100%"
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-labelledby="payoff-title"
        >
          <title id="payoff-title">
            Hold and requested payoff{result ? ' with compiled principal' : ''}.
            Exact values are listed in the mandate inspector.
          </title>
          {priceTicks.map((p) => (
            <line
              key={p}
              className={p === spot ? 'spot-guide' : 'grid-line'}
              x1={price(p)}
              x2={price(p)}
              y1="17"
              y2={bottom}
            />
          ))}
          {value.ticks(5).map((amount) => (
            <g key={amount}>
              <line
                className="grid-line"
                x1={left}
                x2={right}
                y1={value(amount)}
                y2={value(amount)}
              />
              <text
                className="axis-text"
                x={left - 10}
                y={value(amount)}
                dy="0.33em"
                textAnchor="end"
              >
                {measurement.format(amount)}
              </text>
            </g>
          ))}
          <path className="plot-axis" d={`M${left},17V${bottom}H${right}`} />
          <polyline className="hold-line" points={hold} />
          {result && (
            <polyline
              data-testid="compiled-curve"
              className="compiled-line"
              points={result.curve
                .map((p) =>
                  [
                    price(p.price).toFixed(2),
                    value(p.compiled).toFixed(2),
                  ].join(','),
                )
                .join(' ')}
            />
          )}
          <g className={'request-geometry' + (infeasible ? ' attempted' : '')}>
            {requested.length > 1 && (
              <polyline
                points={requested
                  .map((p) => [price(p.price), value(p.value)].join(','))
                  .join(' ')}
              />
            )}
            {validTargets.map((p) =>
              p.exact ? (
                <rect
                  key={p.price}
                  x={price(p.price) - 4}
                  y={value(p.value) - 4}
                  width="8"
                  height="8"
                  transform={`rotate(45 ${price(p.price)} ${value(p.value)})`}
                  className="target-point exact"
                />
              ) : (
                <circle
                  key={p.price}
                  cx={price(p.price)}
                  cy={value(p.value)}
                  r="4.5"
                  className="target-point"
                />
              ),
            )}
          </g>
          <rect
            className="anchor-point"
            x={price(spot) - 4}
            y={value(start) - 4}
            width="8"
            height="8"
          />
          <text
            className="anchor-label"
            x={price(spot) - 10}
            y={value(start) - 10}
            textAnchor="end"
          >
            Starting value
          </text>
        </svg>
      </figure>
      <figure className="liquidity-figure" aria-labelledby="liquidity-heading">
        <figcaption className="plot-caption">
          <div>
            <h2 id="liquidity-heading">Liquidity cross-section</h2>
            <p>Contributed liquidity</p>
          </div>
          <span className="plot-note">
            {position
              ? `${measurement.format(position.lowerPrice)}–${measurement.format(position.upperPrice)} QUOTE`
              : result
                ? 'No added liquidity'
                : 'Awaiting compile'}
          </span>
        </figcaption>
        <svg
          className="plot"
          width="100%"
          height="102"
          viewBox={`0 0 ${width} 102`}
          role="img"
          aria-labelledby="liquidity-title"
        >
          <title id="liquidity-title">
            {position
              ? `Modeled liquidity from ${measurement.format(position.lowerPrice)} to ${measurement.format(position.upperPrice)} QUOTE per BASE.`
              : result
                ? 'The compiled portfolio holds the starting assets.'
                : 'No current compiler result.'}
          </title>
          {priceTicks.map((p) => (
            <g key={p}>
              <line
                className={p === spot ? 'spot-guide' : 'grid-line'}
                x1={price(p)}
                x2={price(p)}
                y1="4"
                y2="53"
              />
              <text
                className="axis-text"
                x={price(p)}
                y="71"
                textAnchor="middle"
              >
                {p}
              </text>
            </g>
          ))}
          <line className="plot-axis" x1={left} x2={right} y1="53" y2="53" />
          {position && (
            <g>
              <rect
                className="range-area"
                x={price(position.lowerPrice)}
                y="10"
                width={price(position.upperPrice) - price(position.lowerPrice)}
                height="43"
              />
              <text
                className="range-label"
                x={
                  (price(position.lowerPrice) + price(position.upperPrice)) / 2
                }
                y="36"
                textAnchor="middle"
              >
                {measurement.format(position.liquidity)} L
              </text>
            </g>
          )}
          <text
            className="axis-text axis-title"
            x={(left + right) / 2}
            y="94"
            textAnchor="middle"
          >
            Price · QUOTE per BASE
          </text>
        </svg>
      </figure>
    </div>
  )
}
