import { useEffect, useId, useRef, useState } from 'react'
import { formatUnits } from 'viem'
import { holdValue } from '../../../packages/contracts/compile.ts'
import type { Plan, Snapshot } from '../../../packages/contracts/compile.ts'
import { inventoryAt } from '../../../packages/contracts/geometry.ts'
import { CheckIcon, CloseIcon } from './icons.tsx'
import { measure, signed, templates } from './study.ts'
import type { Template } from './study.ts'

export type GuideStepId = 'shape' | 'sculpt' | 'scrub' | 'wall' | 'committee'
export type GuideHighlight = 'payoff' | 'scrubber' | 'reserve' | null

export type GuideState = {
  dismissed: boolean
  completed: GuideStepId[]
}

const GUIDE_STORAGE_KEY = 'contour-guide-v1'

export const GUIDE_STEPS: { id: GuideStepId; label: string }[] = [
  { id: 'shape', label: '1. Pick a goal' },
  { id: 'sculpt', label: '2. Reshape curve' },
  { id: 'scrub', label: '3. Test price move' },
  { id: 'wall', label: '4. Hit The Wall' },
  { id: 'committee', label: '5. Ask Committee' },
]

function isGuideStepId(value: unknown): value is GuideStepId {
  return GUIDE_STEPS.some((step) => step.id === value)
}

export function loadGuideState(): GuideState {
  try {
    const raw = localStorage.getItem(GUIDE_STORAGE_KEY)
    if (!raw) return { dismissed: false, completed: [] }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return { dismissed: false, completed: [] }
    }
    const record = parsed as { dismissed?: unknown; completed?: unknown }
    const dismissed = record.dismissed === true
    const completed = Array.isArray(record.completed)
      ? [...new Set(record.completed.filter(isGuideStepId))]
      : []
    return { dismissed, completed }
  } catch {
    return { dismissed: false, completed: [] }
  }
}

export function saveGuideState(state: GuideState) {
  try {
    localStorage.setItem(GUIDE_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage restrictions in private browsing.
  }
}

function formatRawTotal(rawValues: string[], decimals: number) {
  const total = rawValues.reduce((sum, item) => sum + BigInt(item), 0n)
  const num = Number(formatUnits(total, decimals))
  if (num === 0) return '0'
  if (num < 0.0001) return num.toExponential(2)
  return new Intl.NumberFormat('en', { maximumFractionDigits: 4 }).format(num)
}

export function HelpTip({
  topic,
  body,
  align = 'right',
}: {
  topic: string
  body: string
  align?: 'left' | 'right'
}) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const noteId = useId()

  useEffect(() => {
    if (!open) return
    function onPointerDown(event: PointerEvent) {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <span className="help-tip" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className="help-trigger"
        aria-label={`About ${topic}`}
        aria-expanded={open}
        aria-controls={open ? noteId : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        ?
      </button>
      {open && (
        <div id={noteId} className={`help-popover align-${align}`} role="note">
          <strong>{topic}</strong>
          <p>{body}</p>
        </div>
      )}
    </span>
  )
}

export function PlanSummary({
  basis,
  plan,
  cursor,
  stale,
}: {
  basis: Snapshot
  plan?: Plan
  cursor: number
  stale: boolean
}) {
  if (!plan) return null

  const base = basis.base.symbol
  const quote = basis.quote.symbol
  const baseDeployed = formatRawTotal(
    plan.positions.map((pos) => pos.baseRaw),
    basis.base.decimals,
  )
  const quoteDeployed = formatRawTotal(
    plan.positions.map((pos) => pos.quoteRaw),
    basis.quote.decimals,
  )
  const trade = plan.trades[0]
  const showHypothetical =
    Math.abs(cursor - basis.spot) > Math.max(1e-9, basis.spot * 0.002)
  const inv = showHypothetical ? inventoryAt(plan, cursor) : null
  const held = showHypothetical ? holdValue(basis, cursor) : 0
  const pctMove = ((cursor - basis.spot) / Math.max(1e-12, basis.spot)) * 100

  return (
    <section
      className={`plan-summary${stale ? ' stale' : ''}`}
      aria-label="Plan summary"
    >
      <p>
        {plan.positions.length === 0 ? (
          <>
            Holds all assets outside the pool (0 LP ranges).{' '}
            <strong>
              {measure.format(plan.freeBase)} {base}
            </strong>{' '}
            and{' '}
            <strong>
              {measure.format(plan.freeQuote)} {quote}
            </strong>{' '}
            stay free to spend.
          </>
        ) : (
          <>
            Keeps{' '}
            <strong>
              {measure.format(plan.freeQuote)} {quote}
            </strong>{' '}
            free outside LP. Deploys{' '}
            <strong>
              {baseDeployed} {base} + {quoteDeployed} {quote}
            </strong>{' '}
            across {plan.positions.length}{' '}
            {plan.positions.length === 1 ? 'range' : 'ranges'}.{' '}
            {trade &&
            trade.holdMove !== null &&
            trade.holdMove !== undefined ? (
              <>
                Cuts swap price move from {measure.format(trade.holdMove)}% to{' '}
                <strong>{measure.format(trade.move)}%</strong>.
              </>
            ) : (
              <>
                Matches target curve within {measure.format(plan.maxError)}{' '}
                {quote}.
              </>
            )}
          </>
        )}
      </p>
      {inv && (
        <p className="plan-summary-hypothetical">
          At {measure.format(Number(cursor.toPrecision(4)))} (
          {signed.format(Number(pctMove.toFixed(1)))}% vs pool): portfolio is{' '}
          <strong>
            {measure.format(inv.value)} {quote}
          </strong>{' '}
          ({signed.format(inv.value - held)} vs holding), with{' '}
          {measure.format(plan.freeQuote)} {quote} free and{' '}
          {measure.format(inv.insideQuote)} {quote} inside LP.
        </p>
      )}
    </section>
  )
}

export function OnboardingStrip({
  basis,
  activeTemplate,
  activeStep,
  completed,
  canReturnFromWall,
  onSelectStep,
  onSelectPreset,
  onScrubPercent,
  onResetPrice,
  onTryWall,
  onReturnFromWall,
  onOpenCommittee,
  onDismiss,
}: {
  basis: Snapshot
  activeTemplate: Template
  activeStep: GuideStepId | null
  completed: GuideStepId[]
  canReturnFromWall: boolean
  onSelectStep: (step: GuideStepId | null) => void
  onSelectPreset: (name: Template) => void
  onScrubPercent: (pct: number) => void
  onResetPrice: () => void
  onTryWall: () => void
  onReturnFromWall: () => void
  onOpenCommittee: () => void
  onDismiss: () => void
}) {
  const completedSet = new Set(completed)
  const currentIndex = GUIDE_STEPS.findIndex((s) => s.id === activeStep)
  const nextStep =
    currentIndex >= 0 && currentIndex < GUIDE_STEPS.length - 1
      ? GUIDE_STEPS[currentIndex + 1]
      : null

  return (
    <section className="guide-strip" aria-label="Studio guide">
      <div className="guide-head">
        <div className="guide-copy">
          <strong>Shape your portfolio first.</strong>{' '}
          <span>
            Contour compiles exact LP ranges from your wallet while keeping your
            cash reserve untouched.
          </span>
        </div>
        <div className="guide-head-actions">
          {completed.length > 0 && (
            <span className="guide-progress">
              {completed.length}/{GUIDE_STEPS.length} tried
            </span>
          )}
          <button
            type="button"
            className="quiet-action guide-dismiss"
            aria-label="Hide guide"
            onClick={onDismiss}
          >
            <CloseIcon size={13} />
            Hide
          </button>
        </div>
      </div>

      <div className="guide-steps">
        {GUIDE_STEPS.map((step) => {
          const isOpen = activeStep === step.id
          const isDone = completedSet.has(step.id)
          return (
            <button
              key={step.id}
              type="button"
              className={`guide-step-btn${isDone ? ' done' : ''}`}
              aria-pressed={isOpen}
              onClick={() => onSelectStep(isOpen ? null : step.id)}
            >
              {isDone && <CheckIcon size={12} />}
              <span>{step.label}</span>
            </button>
          )
        })}
      </div>

      {activeStep && (
        <div className="guide-detail">
          {activeStep === 'shape' && (
            <>
              <p>
                Start from a financial goal instead of guessing tick ranges.
                Each shape sets an initial reserve and target curve you can
                refine below.
              </p>
              <div className="guide-detail-actions">
                {templates.map((preset) => (
                  <button
                    key={preset.name}
                    type="button"
                    className="quiet-action"
                    aria-pressed={activeTemplate === preset.name}
                    onClick={() => onSelectPreset(preset.name)}
                  >
                    {preset.name}
                  </button>
                ))}
                {nextStep && (
                  <button
                    type="button"
                    className="quiet-action primary-action"
                    onClick={() => onSelectStep(nextStep.id)}
                  >
                    Next step
                  </button>
                )}
              </div>
            </>
          )}

          {activeStep === 'sculpt' && (
            <>
              <p>
                Drag any hollow dot on the Payoff chart up or down, or adjust
                Quote reserve minimum in Mandate. Ranges recompile
                automatically.
              </p>
              <div className="guide-detail-actions">
                {nextStep && (
                  <button
                    type="button"
                    className="quiet-action primary-action"
                    onClick={() => onSelectStep(nextStep.id)}
                  >
                    Next step
                  </button>
                )}
              </div>
            </>
          )}

          {activeStep === 'scrub' && (
            <>
              <p>
                Simulate a market drop or rally to inspect how tokens shift
                between free cash and LP positions. No transaction is sent.
              </p>
              <div className="guide-detail-actions">
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() => onScrubPercent(-25)}
                >
                  Simulate -25%
                </button>
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() => onScrubPercent(25)}
                >
                  Simulate +25%
                </button>
                <button
                  type="button"
                  className="quiet-action"
                  onClick={onResetPrice}
                >
                  Reset price
                </button>
                {nextStep && (
                  <button
                    type="button"
                    className="quiet-action primary-action"
                    onClick={() => onSelectStep(nextStep.id)}
                  >
                    Next step
                  </button>
                )}
              </div>
            </>
          )}

          {activeStep === 'wall' && (
            <>
              <p>
                AMM math and wallet balances have hard limits. Load the
                concavity study to see Contour block an impossible curve and
                offer a one-click fix.
              </p>
              <div className="guide-detail-actions">
                <button
                  type="button"
                  className="quiet-action"
                  onClick={onTryWall}
                >
                  Load concavity wall
                </button>
                {canReturnFromWall && basis.market === 'concavity' && (
                  <button
                    type="button"
                    className="quiet-action"
                    onClick={onReturnFromWall}
                  >
                    Back to previous pool
                  </button>
                )}
                {nextStep && (
                  <button
                    type="button"
                    className="quiet-action primary-action"
                    onClick={() => onSelectStep(nextStep.id)}
                  >
                    Next step
                  </button>
                )}
              </div>
            </>
          )}

          {activeStep === 'committee' && (
            <>
              <p>
                A CFO (reserves and curve fit) and Market Maker (pool depth)
                debate using the same compiler. Recorded replays work
                immediately with no API key.
              </p>
              <div className="guide-detail-actions">
                <button
                  type="button"
                  className="quiet-action"
                  onClick={onOpenCommittee}
                >
                  Open Committee
                </button>
                <button
                  type="button"
                  className="quiet-action primary-action"
                  onClick={() => onSelectStep(null)}
                >
                  Done
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}
