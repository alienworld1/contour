import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { MouseEvent, PointerEvent } from 'react'
import { scaleLinear } from 'd3-scale'
import { MoonIcon, SunIcon } from './icons.tsx'
import { RoleMark } from './committee.tsx'
import type { Theme } from './theme.ts'
import {
  BASE_HOLDING,
  DOMAIN,
  LANDING_PRESETS,
  QUOTE_HOLDING,
  SPOT,
  evaluateLandingPreset,
  liquidityCrossSection,
  samplePayoffCurve,
} from './landing-math.ts'
import type { LandingPresetId } from './landing-math.ts'

type LandingProps = {
  onNavigate: (to: string) => void
  theme: Theme
  onToggleTheme: () => void
}

type WallCase = 'concavity' | 'reserve'

const quoteFmt = new Intl.NumberFormat('en', { maximumFractionDigits: 2 })
const tokenFmt = new Intl.NumberFormat('en', { maximumFractionDigits: 4 })

function isPlainClick(event: MouseEvent<HTMLAnchorElement>) {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  )
}

function BrandMark() {
  return (
    <svg
      className="landing-brand-mark"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d="M3 18C8 9 13 6 21 6M3 18C9 12 14 11 21 11M3 18C9 15 15 16 21 16" />
    </svg>
  )
}

function PresetThumbnail({ presetId }: { presetId: LandingPresetId }) {
  const curve = useMemo(() => samplePayoffCurve(presetId, 36), [presetId])
  const bins = useMemo(() => liquidityCrossSection(presetId), [presetId])

  const x = scaleLinear(DOMAIN, [14, 246])
  const allVals = curve.flatMap((pt) => [pt.hold, pt.compiled])
  const minVal = Math.min(...allVals) * 0.94
  const maxVal = Math.max(...allVals) * 1.03
  const y = scaleLinear([minVal, maxVal], [92, 14])
  const maxLiq = Math.max(1, ...bins.map((bin) => bin.existing + bin.proposed))

  const holdPath = curve
    .map(
      (pt, idx) =>
        `${idx === 0 ? 'M' : 'L'}${x(pt.price).toFixed(1)},${y(pt.hold).toFixed(1)}`,
    )
    .join(' ')
  const compiledPath = curve
    .map(
      (pt, idx) =>
        `${idx === 0 ? 'M' : 'L'}${x(pt.price).toFixed(1)},${y(pt.compiled).toFixed(1)}`,
    )
    .join(' ')

  return (
    <svg
      className="landing-preset-svg"
      viewBox="0 0 260 132"
      role="img"
      aria-label={`Illustrative payoff and liquidity profile for ${presetId}`}
    >
      <line x1="14" y1="98" x2="246" y2="98" className="landing-grid-line" />
      <line
        x1={x(SPOT).toFixed(1)}
        y1="10"
        x2={x(SPOT).toFixed(1)}
        y2="98"
        className="landing-grid-line"
      />
      <path d={holdPath} className="landing-hold-line" />
      <path d={compiledPath} className="landing-compiled-line" />
      <rect
        x={x(SPOT) - 3}
        y={y(BASE_HOLDING * SPOT + QUOTE_HOLDING) - 3}
        width="6"
        height="6"
        className="landing-anchor-square"
      />
      {bins.map((bin) => {
        const x1 = x(bin.lower)
        const x2 = x(bin.upper)
        const totalH = ((bin.existing + bin.proposed) / maxLiq) * 22
        const existingH = (bin.existing / maxLiq) * 22
        const proposedH = Math.max(0, totalH - existingH)
        return (
          <g key={`${bin.lower}-${bin.upper}`}>
            <rect
              x={x1}
              y={124 - existingH}
              width={Math.max(1, x2 - x1)}
              height={existingH}
              className="landing-liq-existing"
            />
            {proposedH > 0 && (
              <rect
                x={x1}
                y={124 - existingH - proposedH}
                width={Math.max(1, x2 - x1)}
                height={proposedH}
                className="landing-liq-proposed"
              />
            )}
          </g>
        )
      })}
      <line x1="14" y1="124" x2="246" y2="124" className="landing-axis-line" />
    </svg>
  )
}

function WallIllustration({ mode }: { mode: WallCase }) {
  const hatchId = useId()
  if (mode === 'concavity') {
    const x = scaleLinear([1500, 3750], [64, 458])
    const y = scaleLinear([20000, 41500], [218, 24])
    const p1 = { price: 1750, val: 24000 }
    const p2 = { price: 2500, val: 30000 }
    const limitAt3500 = 38000
    const attemptAt3500 = 39000
    const edgeVal = 24000 + ((3750 - 1750) / (2500 - 1750)) * (30000 - 24000)

    const forbiddenPoly = [
      `${x(2500).toFixed(1)},${y(30000).toFixed(1)}`,
      `${x(3750).toFixed(1)},${y(edgeVal).toFixed(1)}`,
      `${x(3750).toFixed(1)},24`,
      `${x(2500).toFixed(1)},24`,
    ].join(' ')

    return (
      <div className="landing-wall-frame">
        <svg
          className="landing-wall-svg"
          viewBox="0 0 560 256"
          role="img"
          aria-label="Concavity limit diagram showing pinned checkpoints and attempted payoff above boundary"
        >
          <defs>
            <pattern
              id={hatchId}
              width="8"
              height="8"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line
                x1="0"
                y1="0"
                x2="0"
                y2="8"
                stroke="var(--persimmon)"
                strokeWidth="1.5"
                strokeOpacity="0.45"
              />
            </pattern>
          </defs>
          {[24000, 30000, 38000].map((v) => (
            <g key={v}>
              <line
                x1="64"
                y1={y(v)}
                x2="458"
                y2={y(v)}
                className="landing-grid-line"
              />
              <text
                x="56"
                y={y(v) + 4}
                textAnchor="end"
                className="landing-svg-tick"
              >
                {quoteFmt.format(v)}
              </text>
            </g>
          ))}
          {[1750, 2500, 3500].map((p) => (
            <g key={p}>
              <line
                x1={x(p)}
                y1="24"
                x2={x(p)}
                y2="218"
                className="landing-grid-line"
              />
              <text
                x={x(p)}
                y="238"
                textAnchor="middle"
                className="landing-svg-tick"
              >
                {p}
              </text>
            </g>
          ))}
          <polygon points={forbiddenPoly} fill={`url(#${hatchId})`} />
          <line
            x1={x(p1.price)}
            y1={y(p1.val)}
            x2={x(3750)}
            y2={y(edgeVal)}
            className="landing-wall-bound"
          />
          <polyline
            points={`${x(p1.price)},${y(p1.val)} ${x(p2.price)},${y(p2.val)} ${x(3500)},${y(limitAt3500)}`}
            className="landing-compiled-line"
          />
          <line
            x1={x(p2.price)}
            y1={y(p2.val)}
            x2={x(3500)}
            y2={y(attemptAt3500)}
            className="landing-wall-ghost"
          />
          <line
            x1={x(3500)}
            y1={y(limitAt3500)}
            x2={x(3500)}
            y2={y(attemptAt3500)}
            className="landing-wall-span"
          />
          <rect
            x={x(p1.price) - 5}
            y={y(p1.val) - 5}
            width="10"
            height="10"
            className="landing-pin-square"
          />
          <rect
            x={x(p2.price) - 5}
            y={y(p2.val) - 5}
            width="10"
            height="10"
            className="landing-pin-square"
          />
          <circle
            cx={x(3500)}
            cy={y(limitAt3500)}
            r="5"
            className="landing-feasible-node"
          />
          <circle
            cx={x(3500)}
            cy={y(attemptAt3500)}
            r="5.5"
            className="landing-ghost-node"
          />
          <text
            x={x(3500) - 10}
            y={y(attemptAt3500) - 10}
            textAnchor="end"
            className="landing-svg-warn"
          >
            Attempted 39,000
          </text>
          <text
            x={x(3500) + 10}
            y={y(limitAt3500) + 18}
            textAnchor="start"
            className="landing-svg-label"
          >
            Max 38,000
          </text>
        </svg>
        <div className="landing-wall-note">
          <h3>This curve cannot reach 39,000 here.</h3>
          <p>
            Pinned checkpoints at 1,750 and 2,500 set a concavity limit of
            38,000 at price 3,500. The requested target is 1,000 quote tokens
            above that bound.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="landing-wall-frame">
      <svg
        className="landing-wall-svg"
        viewBox="0 0 560 256"
        role="img"
        aria-label="Reserve constraint diagram showing 700 USDC locked reserve leaving 300 USDC for the pool"
      >
        <defs>
          <pattern
            id={hatchId}
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line
              x1="0"
              y1="0"
              x2="0"
              y2="8"
              stroke="var(--persimmon)"
              strokeWidth="1.5"
              strokeOpacity="0.45"
            />
          </pattern>
        </defs>
        <rect
          x="64"
          y="42"
          width="440"
          height="38"
          rx="4"
          className="landing-bar-track"
        />
        <rect
          x="64"
          y="42"
          width="308"
          height="38"
          className="landing-bar-citron"
        />
        <rect
          x="372"
          y="42"
          width="132"
          height="38"
          className="landing-bar-cobalt"
        />
        <text
          x="218"
          y="65"
          textAnchor="middle"
          className="landing-svg-darklabel"
        >
          Locked reserve: 700 USDC
        </text>
        <text x="438" y="65" textAnchor="middle" className="landing-svg-label">
          Available: 300
        </text>

        <rect
          x="64"
          y="132"
          width="440"
          height="38"
          rx="4"
          className="landing-bar-track"
        />
        <rect
          x="64"
          y="132"
          width="238"
          height="38"
          className="landing-bar-citron"
        />
        <rect
          x="302"
          y="132"
          width="202"
          height="38"
          fill={`url(#${hatchId})`}
          stroke="var(--persimmon-strong)"
          strokeWidth="1.5"
        />
        <line
          x1="372"
          y1="34"
          x2="372"
          y2="184"
          className="landing-wall-bound"
        />
        <text x="403" y="155" textAnchor="middle" className="landing-svg-warn">
          Needs 460 USDC
        </text>
        <text x="372" y="205" textAnchor="middle" className="landing-svg-warn">
          160 USDC short of locked reserve
        </text>
      </svg>
      <div className="landing-wall-note">
        <h3>Locked reserve leaves 300 USDC for the pool.</h3>
        <p>
          Your 700 USDC cash reserve stays untouched outside positions. Lower
          the downside payoff target or explicitly reduce the reserve instead of
          running a hidden swap.
        </p>
      </div>
    </div>
  )
}

function CommitteeTradeoffPlot() {
  const x = scaleLinear([0, 80], [64, 480])
  const y = scaleLinear([0.7, 2.1], [232, 24])

  const candidates = [
    { err: 58, move: 0.96 },
    { err: 48, move: 1.32 },
    { err: 34, move: 1.56 },
    { err: 18, move: 1.72 },
    { err: 7, move: 1.88 },
  ]
  const cfo = { err: 4.2, move: 1.44 }
  const maker = { err: 38, move: 0.94 }
  const chair = { err: 11.8, move: 1.12 }

  const frontier = [cfo, chair, maker]
    .map((pt) => `${x(pt.err).toFixed(1)},${y(pt.move).toFixed(1)}`)
    .join(' ')

  return (
    <figure className="landing-tradeoff-figure">
      <svg
        className="landing-tradeoff-svg"
        viewBox="0 0 510 278"
        role="img"
        aria-label="Illustrative committee tradeoff plot comparing checkpoint error against terminal price move"
      >
        {[0.8, 1.2, 1.6, 2.0].map((m) => (
          <g key={m}>
            <line
              x1="64"
              y1={y(m)}
              x2="480"
              y2={y(m)}
              className="landing-grid-line"
            />
            <text
              x="56"
              y={y(m) + 4}
              textAnchor="end"
              className="landing-svg-tick"
            >
              {m.toFixed(1)}%
            </text>
          </g>
        ))}
        {[0, 20, 40, 60, 80].map((e) => (
          <g key={e}>
            <line
              x1={x(e)}
              y1="24"
              x2={x(e)}
              y2="232"
              className="landing-grid-line"
            />
            <text
              x={x(e)}
              y="250"
              textAnchor="middle"
              className="landing-svg-tick"
            >
              {e}
            </text>
          </g>
        ))}
        <text x="272" y="270" textAnchor="middle" className="landing-svg-axis">
          Max checkpoint error (USDC, lower is better)
        </text>
        <polyline points={frontier} className="landing-frontier-line" />
        {candidates.map((pt, idx) => (
          <circle
            key={idx}
            cx={x(pt.err)}
            cy={y(pt.move)}
            r="3.5"
            className="landing-candidate-dot"
          />
        ))}
        <rect
          x={x(cfo.err) - 6}
          y={y(cfo.move) - 6}
          width="12"
          height="12"
          className="landing-cfo-marker"
        />
        <text
          x={x(cfo.err) + 11}
          y={y(cfo.move) + 4}
          className="landing-svg-persimmon"
        >
          CFO
        </text>

        <g transform={`translate(${x(maker.err)}, ${y(maker.move)})`}>
          <line x1="-6" y1="4" x2="2" y2="4" className="landing-maker-bar" />
          <line x1="-2" y1="0" x2="6" y2="0" className="landing-maker-bar" />
          <line x1="-4" y1="-4" x2="4" y2="-4" className="landing-maker-bar" />
        </g>
        <text
          x={x(maker.err)}
          y={y(maker.move) - 12}
          textAnchor="middle"
          className="landing-svg-cobalt"
        >
          Market Maker
        </text>

        <circle
          cx={x(chair.err)}
          cy={y(chair.move)}
          r="9"
          className="landing-chair-ring"
        />
        <circle
          cx={x(chair.err)}
          cy={y(chair.move)}
          r="4"
          className="landing-chair-dot"
        />
        <text
          x={x(chair.err) + 14}
          y={y(chair.move) + 4}
          className="landing-svg-label"
        >
          Chair selection
        </text>
      </svg>
      <figcaption className="landing-caption">
        Illustrative committee comparison. Evaluated frontier links tested
        compiler candidates. Lower error and lower price move are toward the
        bottom left.
      </figcaption>
    </figure>
  )
}

export function Landing({ onNavigate, theme, onToggleTheme }: LandingProps) {
  const [presetId, setPresetId] = useState<LandingPresetId>('commons')
  const [cursor, setCursor] = useState<number>(SPOT)
  const [wallCase, setWallCase] = useState<WallCase>('concavity')
  const [scrolled, setScrolled] = useState(false)

  const stageRef = useRef<HTMLDivElement>(null)
  const scrubbingRef = useRef(false)
  const [stageWidth, setStageWidth] = useState(920)

  useEffect(() => {
    function onScroll() {
      setScrolled(window.scrollY > 12)
    }
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    const el = stageRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const next = Math.round(entries[0]?.contentRect.width ?? 920)
      if (next > 240) setStageWidth(next)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const evaluated = useMemo(
    () => evaluateLandingPreset(presetId, cursor),
    [presetId, cursor],
  )
  const curve = useMemo(() => samplePayoffCurve(presetId, 84), [presetId])
  const bins = useMemo(() => liquidityCrossSection(presetId), [presetId])

  const isNarrow = stageWidth < 560
  const plotLeft = isNarrow ? 48 : 62
  const plotRight = stageWidth - (isNarrow ? 16 : 24)
  const payoffHeight = isNarrow ? 196 : 232
  const payoffTop = 18
  const payoffBottom = payoffHeight - 16
  const liqHeight = isNarrow ? 92 : 98
  const liqBottom = liqHeight - 28

  const xScale = scaleLinear(DOMAIN, [plotLeft, plotRight]).clamp(true)
  const values = curve.flatMap((pt) => [pt.hold, pt.compiled])
  const minVal = Math.min(...values) * 0.96
  const maxVal = Math.max(...values) * 1.03
  const yScale = scaleLinear([minVal, maxVal], [payoffBottom, payoffTop])
  const yTicks = yScale.ticks(isNarrow ? 3 : 4)
  const priceTicks = isNarrow
    ? [60, 80, 100, 120, 140, 160]
    : [60, 80, 100, 120, 140, 160]
  const maxLiquidity = Math.max(
    1,
    ...bins.map((bin) => bin.existing + bin.proposed),
  )

  const holdPath = curve
    .map(
      (pt, idx) =>
        `${idx === 0 ? 'M' : 'L'}${xScale(pt.price).toFixed(1)},${yScale(pt.hold).toFixed(1)}`,
    )
    .join(' ')
  const compiledPath = curve
    .map(
      (pt, idx) =>
        `${idx === 0 ? 'M' : 'L'}${xScale(pt.price).toFixed(1)},${yScale(pt.compiled).toFixed(1)}`,
    )
    .join(' ')

  function updateCursorFromClientX(clientX: number, svgEl: SVGSVGElement) {
    const rect = svgEl.getBoundingClientRect()
    if (rect.width <= 0) return
    const svgX = ((clientX - rect.left) / rect.width) * stageWidth
    const nextPrice = Math.round(xScale.invert(svgX))
    setCursor(Math.min(DOMAIN[1], Math.max(DOMAIN[0], nextPrice)))
  }

  function handlePlotPointerDown(event: PointerEvent<SVGSVGElement>) {
    scrubbingRef.current = true
    event.currentTarget.setPointerCapture(event.pointerId)
    updateCursorFromClientX(event.clientX, event.currentTarget)
  }

  function handlePlotPointerMove(event: PointerEvent<SVGSVGElement>) {
    if (!scrubbingRef.current) return
    updateCursorFromClientX(event.clientX, event.currentTarget)
  }

  function handlePlotPointerEnd(event: PointerEvent<SVGSVGElement>) {
    if (!scrubbingRef.current) return
    scrubbingRef.current = false
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  function navigateTo(event: MouseEvent<HTMLAnchorElement>, to: string) {
    if (!isPlainClick(event)) return
    event.preventDefault()
    onNavigate(to)
  }

  const totalQuoteEq = Math.max(1e-9, evaluated.compiledValue)
  const freeQuoteShare = (evaluated.freeQuote / totalQuoteEq) * 100
  const lpQuoteShare = (evaluated.lpQuote / totalQuoteEq) * 100
  const freeBaseShare = ((evaluated.freeBase * cursor) / totalQuoteEq) * 100
  const lpBaseShare = ((evaluated.lpBase * cursor) / totalQuoteEq) * 100

  const cursorX = xScale(cursor)
  const spotVal = BASE_HOLDING * SPOT + QUOTE_HOLDING

  return (
    <div className="landing-page">
      <header
        className={scrolled ? 'landing-header is-scrolled' : 'landing-header'}
      >
        <div className="landing-header-inner">
          <a
            href="/"
            className="landing-wordmark"
            onClick={(event) => navigateTo(event, '/')}
          >
            <BrandMark />
            <span>contour</span>
          </a>

          <nav className="landing-nav" aria-label="Primary">
            <a href="#drafting-table" className="landing-nav-link">
              How it works
            </a>
            <a href="#committee" className="landing-nav-link">
              Committee
            </a>
            <a href="/evidence/index.html" className="landing-nav-link">
              Evidence
            </a>
            <button
              type="button"
              className="landing-theme-toggle"
              onClick={onToggleTheme}
              aria-label={
                theme === 'light'
                  ? 'Switch to dark theme'
                  : 'Switch to light theme'
              }
            >
              {theme === 'light' ? (
                <MoonIcon size={16} />
              ) : (
                <SunIcon size={16} />
              )}
            </button>
            <a
              href="/studio"
              className="landing-btn-primary landing-header-cta"
              onClick={(event) => navigateTo(event, '/studio')}
            >
              Open studio
            </a>
          </nav>
        </div>
      </header>

      <main>
        <section className="landing-hero">
          <div className="landing-hero-copy">
            <h1>Give your liquidity shape.</h1>
            <p className="landing-hero-lead">
              Draw how your portfolio should behave across prices. Contour
              compiles the exact tick ranges and reserves from your wallet.
            </p>
            <a
              href="/studio"
              className="landing-btn-primary landing-hero-cta"
              onClick={(event) => navigateTo(event, '/studio')}
            >
              Open studio
            </a>
          </div>

          <div
            className="landing-stage"
            aria-label="Interactive payoff and liquidity workbench"
          >
            <div className="landing-stage-bar">
              <div
                className="landing-segmented"
                role="group"
                aria-label="Starting shape"
              >
                {LANDING_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={presetId === preset.id}
                    onClick={() => setPresetId(preset.id)}
                  >
                    {preset.name}
                  </button>
                ))}
              </div>
              <p className="landing-caption">
                Illustrative example (10 TOKEN and 1,000 USDC, principal only,
                fees excluded)
              </p>
            </div>

            <div className="landing-plots" ref={stageRef}>
              <div className="landing-plot-header">
                <span className="landing-plot-title">
                  Payoff curve (USDC value)
                </span>
                <div className="landing-plot-legend">
                  <span>
                    <i className="landing-swatch-hold" aria-hidden="true" />
                    Hold
                  </span>
                  <span>
                    <i className="landing-swatch-compiled" aria-hidden="true" />
                    Compiled principal
                  </span>
                  <span>
                    <i className="landing-swatch-cursor" aria-hidden="true" />
                    Hypothetical price
                  </span>
                </div>
              </div>

              <svg
                className="landing-plot-svg"
                viewBox={`0 0 ${stageWidth} ${payoffHeight}`}
                onPointerDown={handlePlotPointerDown}
                onPointerMove={handlePlotPointerMove}
                onPointerUp={handlePlotPointerEnd}
                onPointerCancel={handlePlotPointerEnd}
                role="img"
                aria-label={`Payoff curve for ${evaluated.preset.name} across prices 60 to 160`}
              >
                {yTicks.map((tick) => (
                  <g key={tick}>
                    <line
                      x1={plotLeft}
                      y1={yScale(tick)}
                      x2={plotRight}
                      y2={yScale(tick)}
                      className="landing-grid-line"
                    />
                    <text
                      x={plotLeft - 8}
                      y={yScale(tick) + 4}
                      textAnchor="end"
                      className="landing-svg-tick"
                    >
                      {quoteFmt.format(tick)}
                    </text>
                  </g>
                ))}
                {priceTicks.map((p) => (
                  <line
                    key={p}
                    x1={xScale(p)}
                    y1={payoffTop}
                    x2={xScale(p)}
                    y2={payoffBottom}
                    className="landing-grid-line"
                  />
                ))}
                <line
                  x1={xScale(SPOT)}
                  y1={payoffTop}
                  x2={xScale(SPOT)}
                  y2={payoffBottom}
                  className="landing-spot-line"
                />
                <path d={holdPath} className="landing-hold-line" />
                <path d={compiledPath} className="landing-compiled-line" />

                <rect
                  x={xScale(SPOT) - 4.5}
                  y={yScale(spotVal) - 4.5}
                  width="9"
                  height="9"
                  className="landing-anchor-square"
                />
                <text
                  x={xScale(SPOT) + 8}
                  y={yScale(spotVal) + 14}
                  className="landing-svg-tick"
                >
                  Start 100
                </text>

                <text
                  x={plotRight - 4}
                  y={yScale(BASE_HOLDING * DOMAIN[1] + QUOTE_HOLDING) - 8}
                  textAnchor="end"
                  className="landing-svg-tick"
                >
                  Hold
                </text>
                <text
                  x={plotRight - 4}
                  y={yScale(curve[curve.length - 1]?.compiled ?? spotVal) + 20}
                  textAnchor="end"
                  className="landing-svg-label"
                >
                  Compiled
                </text>

                <line
                  x1={cursorX}
                  y1={payoffTop}
                  x2={cursorX}
                  y2={payoffBottom}
                  className="landing-cursor-line"
                />
                <circle
                  cx={cursorX}
                  cy={yScale(evaluated.compiledValue)}
                  r="5.5"
                  className="landing-cursor-dot"
                />
              </svg>

              <div className="landing-plot-header landing-plot-header-sub">
                <span className="landing-plot-title">
                  Liquidity across price
                </span>
                <div className="landing-plot-legend">
                  <span>
                    <i className="landing-swatch-existing" aria-hidden="true" />
                    Existing pool
                  </span>
                  <span>
                    <i className="landing-swatch-proposed" aria-hidden="true" />
                    Proposed LP
                  </span>
                </div>
              </div>

              <svg
                className="landing-plot-svg"
                viewBox={`0 0 ${stageWidth} ${liqHeight}`}
                onPointerDown={handlePlotPointerDown}
                onPointerMove={handlePlotPointerMove}
                onPointerUp={handlePlotPointerEnd}
                onPointerCancel={handlePlotPointerEnd}
                role="img"
                aria-label={`Liquidity distribution for ${evaluated.preset.name} aligned to price axis`}
              >
                {bins.map((bin) => {
                  const x1 = xScale(bin.lower)
                  const x2 = xScale(bin.upper)
                  const existingH =
                    (bin.existing / maxLiquidity) * (liqBottom - 10)
                  const proposedH =
                    (bin.proposed / maxLiquidity) * (liqBottom - 10)
                  return (
                    <g key={`${bin.lower}-${bin.upper}`}>
                      <rect
                        x={x1}
                        y={liqBottom - existingH}
                        width={Math.max(1, x2 - x1)}
                        height={existingH}
                        className="landing-liq-existing"
                      />
                      {proposedH > 0 && (
                        <rect
                          x={x1}
                          y={liqBottom - existingH - proposedH}
                          width={Math.max(1, x2 - x1)}
                          height={proposedH}
                          className="landing-liq-proposed"
                        />
                      )}
                    </g>
                  )
                })}
                <line
                  x1={plotLeft}
                  y1={liqBottom}
                  x2={plotRight}
                  y2={liqBottom}
                  className="landing-axis-line"
                />
                <line
                  x1={cursorX}
                  y1="4"
                  x2={cursorX}
                  y2={liqBottom}
                  className="landing-cursor-line"
                />
                {priceTicks.map((p) => (
                  <g key={p}>
                    <line
                      x1={xScale(p)}
                      y1={liqBottom}
                      x2={xScale(p)}
                      y2={liqBottom + 5}
                      className="landing-axis-line"
                    />
                    <text
                      x={xScale(p)}
                      y={liqBottom + 19}
                      textAnchor="middle"
                      className="landing-svg-tick"
                    >
                      {p}
                    </text>
                  </g>
                ))}
              </svg>

              <div className="landing-scrubber">
                <label
                  htmlFor="landing-scrubber"
                  className="landing-scrubber-label"
                >
                  Hypothetical price
                </label>
                <input
                  id="landing-scrubber"
                  type="range"
                  min={DOMAIN[0]}
                  max={DOMAIN[1]}
                  step={1}
                  value={cursor}
                  onChange={(event) =>
                    setCursor(Number(event.currentTarget.value))
                  }
                  aria-valuetext={`${cursor} USDC per TOKEN`}
                />
                <div className="landing-scrubber-readout">
                  <span className="landing-mono">{cursor} USDC/TOKEN</span>
                  {cursor !== SPOT && (
                    <button
                      type="button"
                      className="landing-reset-btn"
                      onClick={() => setCursor(SPOT)}
                    >
                      Reset to 100
                    </button>
                  )}
                </div>
              </div>

              <div className="landing-inventory">
                <div
                  className="landing-inventory-bar"
                  role="img"
                  aria-label="Modeled portfolio composition in USDC equivalent"
                >
                  <span
                    className="landing-bucket-free-quote"
                    style={{ width: `${freeQuoteShare}%` }}
                  />
                  <span
                    className="landing-bucket-lp-quote"
                    style={{ width: `${lpQuoteShare}%` }}
                  />
                  <span
                    className="landing-bucket-free-base"
                    style={{ width: `${freeBaseShare}%` }}
                  />
                  <span
                    className="landing-bucket-lp-base"
                    style={{ width: `${lpBaseShare}%` }}
                  />
                </div>

                <dl className="landing-readouts">
                  <div>
                    <dt>Portfolio value</dt>
                    <dd
                      className="landing-mono"
                      data-testid="landing-portfolio-value"
                    >
                      {quoteFmt.format(evaluated.compiledValue)} USDC
                    </dd>
                  </div>
                  <div>
                    <dt>
                      <i
                        className="landing-dot-free-quote"
                        aria-hidden="true"
                      />
                      Free USDC
                    </dt>
                    <dd
                      className="landing-mono"
                      data-testid="landing-free-quote"
                    >
                      {quoteFmt.format(evaluated.freeQuote)} USDC
                    </dd>
                  </div>
                  <div>
                    <dt>
                      <i className="landing-dot-lp-quote" aria-hidden="true" />
                      USDC in LP
                    </dt>
                    <dd className="landing-mono" data-testid="landing-lp-quote">
                      {quoteFmt.format(evaluated.lpQuote)} USDC (withdraw to
                      spend)
                    </dd>
                  </div>
                  <div>
                    <dt>
                      <i className="landing-dot-free-base" aria-hidden="true" />
                      Free TOKEN
                    </dt>
                    <dd
                      className="landing-mono"
                      data-testid="landing-free-base"
                    >
                      {tokenFmt.format(evaluated.freeBase)} TOKEN
                    </dd>
                  </div>
                  <div>
                    <dt>
                      <i className="landing-dot-lp-base" aria-hidden="true" />
                      TOKEN in LP
                    </dt>
                    <dd className="landing-mono" data-testid="landing-lp-base">
                      {tokenFmt.format(evaluated.lpBase)} TOKEN
                    </dd>
                  </div>
                </dl>
              </div>
            </div>
          </div>
        </section>

        <section id="drafting-table" className="landing-section">
          <div className="landing-split">
            <div className="landing-prose">
              <h2>Start from the outcome, not the ticks</h2>
              <p>
                On Uniswap or SaucerSwap today, you pick tick ranges and deposit
                amounts first, then try to guess what your portfolio will look
                like if the price moves 40%. Once you combine two or three
                overlapping ranges, almost nobody can do that math in their
                head.
              </p>
              <p>
                Contour reverses that workflow. Set your untouchable cash
                reserve, draw the payoff curve you want, and specify how much
                trading depth the pool needs. A deterministic solver compiles
                the exact integer tick boundaries and token amounts from the
                assets in your wallet.
              </p>
            </div>

            <div
              className="landing-workflow-tracks"
              aria-label="Workflow comparison"
            >
              <div className="landing-track">
                <h3>Usual LP interface</h3>
                <ol>
                  <li>Guess tick ranges by hand</li>
                  <li>Calculate deposits per range</li>
                  <li>Hope portfolio behavior matches intent</li>
                </ol>
              </div>
              <div className="landing-track landing-track-contour">
                <h3>Contour</h3>
                <ol>
                  <li>Shape payoff and lock cash reserve</li>
                  <li>Set pool capacity and max positions</li>
                  <li>Compile exact ranges from your wallet</li>
                </ol>
              </div>
            </div>
          </div>
        </section>

        <section className="landing-section">
          <div className="landing-section-head">
            <div className="landing-prose">
              <h2>See the limits before you spend a cent</h2>
              <p>
                When you drag a point past what AMM math or your wallet allows,
                The Wall stops you immediately. Your requested point stays
                visible as a ghost while Contour explains the exact constraint,
                without running hidden swaps or loosening a locked reserve.
              </p>
            </div>
            <div
              className="landing-segmented"
              role="group"
              aria-label="Constraint example"
            >
              <button
                type="button"
                aria-pressed={wallCase === 'concavity'}
                onClick={() => setWallCase('concavity')}
              >
                Concavity limit
              </button>
              <button
                type="button"
                aria-pressed={wallCase === 'reserve'}
                onClick={() => setWallCase('reserve')}
              >
                Reserve shortfall
              </button>
            </div>
          </div>

          <WallIllustration mode={wallCase} />
        </section>

        <section id="committee" className="landing-section">
          <div className="landing-split">
            <div className="landing-prose">
              <h2>A second opinion grounded in numbers</h2>
              <p>
                When you are torn between protecting cash reserves and deepening
                the pool, summon the Liquidity Committee. Two independent roles
                call the same compiler on your mandate and challenge each other
                with measured numbers.
              </p>

              <ul className="landing-roles">
                <li>
                  <RoleMark style="cfo" />
                  <div>
                    <h3>CFO</h3>
                    <p>Protects uncommitted reserves and payoff fidelity.</p>
                  </div>
                </li>
                <li>
                  <RoleMark style="maker" />
                  <div>
                    <h3>Market Maker</h3>
                    <p>Pushes for trading depth and bounded swap impact.</p>
                  </div>
                </li>
                <li>
                  <RoleMark style="chair" />
                  <div>
                    <h3>Chair</h3>
                    <p>
                      Weighs the measured trade-off and selects a plan, or tells
                      you to hold.
                    </p>
                  </div>
                </li>
              </ul>

              <p>
                AI is optional. You can design, check, and deploy a complete
                portfolio without opening the Committee.
              </p>
            </div>

            <CommitteeTradeoffPlot />
          </div>
        </section>

        <section className="landing-section">
          <h2>Built for deliberate liquidity</h2>
          <div className="landing-audience-grid">
            <article className="landing-audience-item">
              <h3>Protocol treasurers</h3>
              <p>
                Keep enough stablecoins untouched to pay the team while adding
                enough pool depth so normal buyers do not move the price wildly.
              </p>
            </article>
            <article className="landing-audience-item">
              <h3>Founders and large holders</h3>
              <p>
                Gradually turn part of a concentrated volatile stack into quote
                tokens as price climbs, without dumping on thin markets.
              </p>
            </article>
            <article className="landing-audience-item">
              <h3>Careful liquidity providers</h3>
              <p>
                Put part of an existing token pair to work in concentrated
                positions while holding a strict cash reserve outside the pool.
              </p>
            </article>
            <article className="landing-audience-item">
              <h3>Automated agents</h3>
              <p>
                Call the same deterministic compiler through MCP via
                compile_contour instead of guessing tick boundaries.
              </p>
            </article>
          </div>
          <p className="landing-scope-note">
            Contour is not built for day trading, APY chasing, leverage, or
            price predictions. No hidden swaps, no projected yield claims, and
            no chatbot standing between you and the math.
          </p>
        </section>

        <section className="landing-section">
          <div className="landing-prose">
            <h2>Start from a shape, or share your own</h2>
            <p>
              Begin with three editable starting intentions, save portable
              .contour blueprints, or share a link that recompiles for another
              wallet and pool.
            </p>
          </div>

          <div className="landing-presets-grid">
            {LANDING_PRESETS.map((preset) => (
              <article key={preset.id} className="landing-preset-item">
                <PresetThumbnail presetId={preset.id} />
                <h3>{preset.name}</h3>
                <p>{preset.summary}</p>
                <a
                  href={`/studio?preset=${preset.id}`}
                  className="landing-inline-link"
                  onClick={(event) =>
                    navigateTo(event, `/studio?preset=${preset.id}`)
                  }
                >
                  Open in studio
                </a>
              </article>
            ))}
          </div>
        </section>

        <section className="landing-section">
          <h2>Inspect the math, then deploy on testnet</h2>
          <div className="landing-networks-grid">
            <div className="landing-network-item">
              <h3>Ethereum Sepolia (Uniswap v4)</h3>
              <p>
                Read live StateView and V4Quoter liquidity, inspect exact token
                commitments and gas estimates, and sign multi-position mints
                with your wallet.
              </p>
            </div>
            <div className="landing-network-item">
              <h3>Hedera Testnet (SaucerSwap V2 and HCS)</h3>
              <p>
                Authorize a bounded testnet operator to execute approved
                positions within your limits and publish the decision commitment
                hash to HCS.
              </p>
            </div>
          </div>
          <p className="landing-evidence-link-row">
            <a href="/evidence/index.html" className="landing-inline-link">
              Read verification evidence
            </a>
          </p>
        </section>

        <section className="landing-closing">
          <h2>Open the drafting table</h2>
          <p>
            Explore with the local example workspace immediately, or connect to
            Ethereum Sepolia or Hedera Testnet.
          </p>
          <a
            href="/studio"
            className="landing-btn-primary"
            onClick={(event) => navigateTo(event, '/studio')}
          >
            Open studio
          </a>
        </section>
      </main>

      <footer className="landing-footer">
        <div className="landing-footer-inner">
          <div className="landing-footer-brand">
            <BrandMark />
            <span>contour</span>
          </div>
          <div className="landing-footer-links">
            <a href="/studio" onClick={(event) => navigateTo(event, '/studio')}>
              Studio
            </a>
            <a href="/evidence/index.html">Verification</a>
          </div>
          <p className="landing-caption">
            Static principal modeling excludes fees and gas. Testnets only.
          </p>
        </div>
      </footer>
    </div>
  )
}
