import { useEffect, useState } from 'react'
import {
  compileResult,
  decimalPattern,
  example,
  initialRequest,
} from '../../../packages/contracts/compile.ts'
import type {
  CompileRequest,
  CompileResult,
} from '../../../packages/contracts/compile.ts'
import { Plots } from './plots.tsx'

const measure = new Intl.NumberFormat('en', { maximumFractionDigits: 2 })
const signed = new Intl.NumberFormat('en', {
  maximumFractionDigits: 2,
  signDisplay: 'exceptZero',
})

function initialTheme() {
  try {
    return localStorage.getItem('contour-theme') === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

export function Studio() {
  const [theme, setTheme] = useState(initialTheme)
  const [draft, setDraft] = useState(initialRequest)
  const [submitted, setSubmitted] = useState(initialRequest)
  const [response, setResponse] = useState<CompileResult>()
  const dirty =
    draft.reserve !== submitted.reserve ||
    draft.checkpoints.some(
      (point, i) =>
        point.target !== submitted.checkpoints[i]?.target ||
        point.exact !== submitted.checkpoints[i]?.exact,
    )
  const active =
    !dirty && response?.revision === submitted.revision ? response : undefined
  const compiled = active?.status === 'compiled' ? active : undefined
  const status = dirty
    ? 'Changes ready to compile'
    : active?.status === 'compiled'
      ? active.position
        ? 'Compiled · One range'
        : 'Compiled · Hold assets'
      : active?.status === 'infeasible'
        ? 'Infeasible'
        : active?.status === 'unavailable'
          ? 'Compiler unavailable'
          : 'Compiling study'

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('contour-theme', theme)
    } catch {
      // The theme can still change for the current page.
    }
  }, [theme])

  useEffect(() => {
    const controller = new AbortController()
    async function compile() {
      try {
        const response = await fetch('/api/compile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(submitted),
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(8000),
          ]),
        })
        if (response.ok) {
          const result = compileResult.parse(await response.json())
          if (
            !controller.signal.aborted &&
            result.revision === submitted.revision
          ) {
            setResponse(result)
            return
          }
        }
      } catch {
        if (controller.signal.aborted) return
      }
      if (controller.signal.aborted) return
      setResponse({
        schemaVersion: 1,
        revision: submitted.revision,
        snapshotId: example.id,
        purpose: 'evaluation-only',
        status: 'unavailable',
        reason: 'Try compiling again.',
      })
    }
    void compile()
    return () => controller.abort()
  }, [submitted])

  function editCheckpoint(
    index: number,
    changes: Partial<CompileRequest['checkpoints'][number]>,
  ) {
    setDraft((current) => ({
      ...current,
      checkpoints: [
        index === 0
          ? { ...current.checkpoints[0], ...changes }
          : current.checkpoints[0],
        index === 1
          ? { ...current.checkpoints[1], ...changes }
          : current.checkpoints[1],
      ],
    }))
  }

  return (
    <>
      <header className="global-header">
        <div className="wordmark">
          <svg
            viewBox="0 0 24 24"
            width="28"
            height="28"
            fill="none"
            aria-hidden="true"
          >
            <path d="M3 18C8 9 13 6 21 6M3 18C9 12 14 11 21 11M3 18C9 15 15 16 21 16" />
          </svg>
          contour
        </div>
        <button
          className="theme"
          type="button"
          onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        >
          {theme === 'light' ? 'Dark theme' : 'Light theme'}
        </button>
      </header>
      <main className="workspace">
        <section className="study-header" aria-labelledby="study-name">
          <div>
            <p className="workspace-label">
              <span aria-hidden="true" /> Example workspace
            </p>
            <h1 id="study-name">{example.name}</h1>
            <p className="study-provenance">
              Synthetic balances · Evaluation only
            </p>
          </div>
          <dl className="pool-metadata">
            <div>
              <dt>Pair</dt>
              <dd>BASE / QUOTE</dd>
            </div>
            <div>
              <dt>Starting price</dt>
              <dd>{example.spotPrice} QUOTE</dd>
            </div>
            <div>
              <dt>Pool fee</dt>
              <dd>{example.feeBps / 100}%</dd>
            </div>
            <div>
              <dt>Tick spacing</dt>
              <dd>{example.tickSpacing}</dd>
            </div>
          </dl>
        </section>

        <div className="studio-grid">
          <section aria-label="Study canvas" className="min-w-0">
            <Plots
              draft={draft}
              result={compiled}
              infeasible={active?.status === 'infeasible'}
            />
            <dl className="result-bar">
              <div>
                <dt>Starting value</dt>
                <dd>
                  {compiled ? measure.format(compiled.startingValue) : '…'}{' '}
                  <span>QUOTE</span>
                </dd>
              </div>
              <div>
                <dt>Uncommitted quote</dt>
                <dd>
                  {compiled ? measure.format(compiled.freeQuote) : '…'}{' '}
                  <span>QUOTE</span>
                </dd>
              </div>
              <div>
                <dt>Max checkpoint error</dt>
                <dd>
                  {compiled ? measure.format(compiled.maxError) : '…'}{' '}
                  <span>QUOTE</span>
                </dd>
              </div>
            </dl>
          </section>
          <aside className="inspector" aria-labelledby="mandate-heading">
            <div className="inspector-heading">
              <h2 id="mandate-heading">Mandate</h2>
              <span>Up to one range</span>
            </div>
            <dl className="balances">
              <div>
                <dt>Starting base</dt>
                <dd>{measure.format(Number(example.base.amount))} BASE</dd>
              </div>
              <div>
                <dt>Starting quote</dt>
                <dd>{measure.format(Number(example.quote.amount))} QUOTE</dd>
              </div>
            </dl>
            <form
              aria-labelledby="mandate-heading"
              onSubmit={(event) => {
                event.preventDefault()
                setSubmitted((current) => ({
                  ...draft,
                  revision: current.revision + 1,
                }))
              }}
            >
              <div className="form-section">
                <label className="field-label" htmlFor="reserve">
                  Quote reserve minimum
                </label>
                <div className="amount-field">
                  <input
                    id="reserve"
                    name="reserve"
                    inputMode="decimal"
                    required
                    pattern={decimalPattern}
                    title="Enter a nonnegative amount with up to two decimal places."
                    maxLength={9}
                    value={draft.reserve}
                    onChange={(event) =>
                      setDraft({ ...draft, reserve: event.target.value })
                    }
                  />
                  <span aria-hidden="true">QUOTE</span>
                </div>
              </div>
              <fieldset className="form-section checkpoints">
                <legend>Payoff checkpoints</legend>
                {example.checkpointPrices.map((price, index) => {
                  const point = draft.checkpoints[index]
                  const achieved = compiled?.checkpoints[index]
                  return (
                    <div key={price} className="checkpoint">
                      <label
                        className="field-label"
                        htmlFor={`target-${price}`}
                      >
                        Target at {price} QUOTE per BASE
                      </label>
                      <div className="amount-field">
                        <input
                          id={`target-${price}`}
                          name={`target-${price}`}
                          inputMode="decimal"
                          required
                          pattern={decimalPattern}
                          title="Enter a nonnegative amount with up to two decimal places."
                          maxLength={9}
                          value={point?.target ?? ''}
                          onChange={(event) =>
                            editCheckpoint(index, {
                              target: event.target.value,
                            })
                          }
                        />
                        <span aria-hidden="true">QUOTE</span>
                      </div>
                      <label className="pin-label">
                        <input
                          type="checkbox"
                          name={`exact-${price}`}
                          checked={point?.exact ?? false}
                          onChange={(event) =>
                            editCheckpoint(index, {
                              exact: event.target.checked,
                            })
                          }
                        />
                        <span>
                          Require exact target
                          <span className="sr-only"> at {price}</span>
                        </span>
                      </label>
                      {achieved && (
                        <p className="achieved">
                          Compiled{' '}
                          <strong>{measure.format(achieved.compiled)}</strong>{' '}
                          <span>({signed.format(achieved.difference)})</span>
                        </p>
                      )}
                    </div>
                  )
                })}
              </fieldset>
              <div className="compile-actions">
                <button
                  type="submit"
                  className="compile"
                  disabled={!dirty && !active}
                >
                  Compile
                </button>
                <div
                  role="status"
                  className="compile-status"
                  data-status={active?.status}
                >
                  <strong>{status}</strong>
                  {active && active.status !== 'compiled' && (
                    <p>{active.reason}</p>
                  )}
                </div>
              </div>
            </form>
          </aside>
        </div>
      </main>
    </>
  )
}
