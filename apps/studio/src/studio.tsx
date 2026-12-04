import { useEffect, useReducer, useRef, useState } from 'react'
import {
  concavity,
  example,
  holdValue,
  snapshot,
  tokenAmount,
} from '../../../packages/contracts/compile.ts'
import type {
  Failure,
  Snapshot,
  Study,
} from '../../../packages/contracts/compile.ts'
import { checkpointWall } from '../../../packages/contracts/geometry.ts'
import {
  AmountField,
  Capacity,
  Checkpoints,
  CompileStatus,
  Inventory,
  PlanDetails,
  Resolution,
  useSnapshotAge,
} from './mandate.tsx'
import { Plots } from './plots.tsx'
import {
  createHistory,
  editable,
  fromTemplate,
  historyReducer,
  measure,
  templates,
  useCompilation,
} from './study.ts'
import type { Template } from './study.ts'
import { WalletExecution } from './wallet.tsx'
import { latestWalletDesign, sepoliaChain, useWallet } from './wallet-state.ts'

function initialTheme() {
  try {
    return localStorage.getItem('contour-theme') === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

function templatePreview(index: number) {
  const values = [
    [38, 28, 16, 11, 8],
    [42, 29, 22, 18, 17],
    [39, 29, 20, 14, 10],
  ][index]
  return values.map((value, x) => `${5 + x * 24},${value}`).join(' ')
}

export function Studio() {
  const [theme, setTheme] = useState(initialTheme)
  const [restored] = useState(latestWalletDesign)
  const [basis, setBasis] = useState(restored?.basis ?? example)
  const [market, setMarket] = useState<Snapshot['market']>(basis.market)
  const [address, setAddress] = useState(basis.account ?? '')
  const [invert, setInvert] = useState(
    basis.market === 'sepolia' && basis.baseIsToken0,
  )
  const wallet = useWallet()
  const [loadingPool, setLoadingPool] = useState(false)
  const [poolMessage, setPoolMessage] = useState('')
  const [history, dispatch] = useReducer(
    historyReducer,
    {
      name: restored
        ? (templates.find(({ name }) => name === restored.name)?.name ??
          'Manual study')
        : 'The Commons',
      study: restored?.study ?? fromTemplate(example, 'The Commons'),
    },
    createHistory,
  )
  const { study, name } = history.present
  const [selected, setSelected] = useState('left')
  const [dragging, setDragging] = useState(false)
  const [cursor, setCursor] = useState(basis.spot)
  const presetDialog = useRef<HTMLDialogElement>(null)
  const startDesign = useRef<HTMLButtonElement>(null)
  const id = useRef(
    Math.max(
      0,
      ...(restored?.study.checkpoints ?? []).map(({ id }) =>
        /^point-\d+$/.test(id) ? Number(id.slice(6)) : 0,
      ),
    ),
  )
  const expired = useSnapshotAge(basis)
  const compilation = useCompilation(
    study,
    history.revision,
    basis,
    dragging || expired,
  )
  const option = compilation.active?.result?.alternatives[study.ceiling]
  const plan = !expired && option?.status === 'compiled' ? option : undefined
  const priorOption = compilation.previous?.result?.alternatives[study.ceiling]
  const priorPlan = priorOption?.status === 'compiled' ? priorOption : undefined
  const beforeOption =
    compilation.before?.result?.alternatives[compilation.before.request.ceiling]
  const before = beforeOption?.status === 'compiled' ? beforeOption : undefined
  const problem: Failure | undefined = expired
    ? {
        status: 'unavailable',
        category: 'stale',
        reason: 'Pool snapshot expired. Refresh pool data.',
      }
    : (compilation.active?.failure ??
      (option?.status === 'compiled' ? undefined : option))
  const updating = !compilation.active && !expired && !compilation.validation
  const visiblePlan = plan ?? (updating ? priorPlan : undefined)
  const selectedPoint =
    study.checkpoints.find((point) => point.id === selected) ??
    study.checkpoints[0]
  const walls = study.checkpoints
    .filter(({ target }) => target && Number.isFinite(Number(target)))
    .map((point) => checkpointWall(basis, study.checkpoints, point))
  const wall =
    walls.find((entry) => entry?.id === selectedPoint?.id) ??
    walls.find(Boolean)
  const quote = basis.quote.symbol
  const live = market === 'sepolia' || market === 'hedera'
  const changesContext =
    market !== basis.market ||
    (live &&
      (invert !==
        (basis.base.symbol === 'USDC' || basis.base.symbol === 'SAUCE') ||
        address.trim().toLowerCase() !== (basis.account ?? '').toLowerCase()))

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('contour-theme', theme)
    } catch {
      // The theme can still change for the current page.
    }
  }, [theme])

  function edit(update: (current: Study) => Study, key?: string) {
    dispatch({
      type: 'edit',
      key,
      change: (current) => {
        const next = update(current.study)
        return next === current.study ? current : { ...current, study: next }
      },
    })
  }

  function editPoint(
    pointId: string,
    change: Partial<Study['checkpoints'][number]>,
    key?: string,
  ) {
    edit(
      (current) => ({
        ...current,
        checkpoints: current.checkpoints.map((point) =>
          point.id === pointId ? { ...point, ...change } : point,
        ),
      }),
      key,
    )
  }

  function addPoint() {
    const occupied = new Set([
      basis.spot,
      ...study.checkpoints.map((p) => p.price),
    ])
    const prices = [basis.domain[0], ...occupied, basis.domain[1]].sort(
      (a, b) => a - b,
    )
    const widest = prices
      .slice(1)
      .reduce(
        (best, price, index) =>
          price - prices[index] > best[1] - best[0]
            ? [prices[index], price]
            : best,
        [basis.domain[0], basis.domain[0]],
      )
    const price = occupied.has(cursor) ? (widest[0] + widest[1]) / 2 : cursor
    const pointId = 'point-' + ++id.current
    edit((current) => ({
      ...current,
      checkpoints: [
        ...current.checkpoints,
        {
          id: pointId,
          price,
          target: editable(holdValue(basis, price)),
          pinned: false,
          tolerance: '0',
        },
      ],
    }))
    setSelected(pointId)
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLInputElement>('input[name="Checkpoint price"]')
        ?.focus(),
    )
  }

  function useTemplate(choice: Template) {
    dispatch({
      type: 'edit',
      change: () => ({ name: choice, study: fromTemplate(basis, choice) }),
    })
    setSelected('left')
    presetDialog.current?.close()
  }

  function applyBasis(next: Snapshot, preserve: boolean) {
    setBasis(next)
    if (!preserve) {
      dispatch({
        type: 'reset',
        design: {
          name: 'The Commons',
          study: fromTemplate(next, 'The Commons'),
        },
      })
      setCursor(next.spot)
      setSelected(next.market === 'concavity' ? 'attempt' : 'left')
    } else {
      setCursor(next.spot)
    }
  }

  async function openContext(account = address.trim()) {
    setPoolMessage('')
    if (market === 'example' || market === 'concavity') {
      const next = market === 'example' ? example : concavity
      if (next.id !== basis.id) applyBasis(next, false)
      return
    }
    setLoadingPool(true)
    try {
      const query = new URLSearchParams({ market, invert: String(invert) })
      if (account) query.set('address', account)
      const response = await fetch('/api/snapshot?' + query, {
        signal: AbortSignal.timeout(23_000),
      })
      if (!response.ok) {
        setPoolMessage(
          response.status === 400
            ? 'Enter a valid EVM address.'
            : 'Pool data unavailable. Retry.',
        )
        return
      }
      const next = snapshot.parse(await response.json())
      applyBasis(
        next,
        basis.market === next.market &&
          basis.base.symbol === next.base.symbol &&
          basis.account === next.account,
      )
    } catch {
      setPoolMessage('Pool data unavailable. Retry.')
    } finally {
      setLoadingPool(false)
    }
  }

  async function connectWallet() {
    setLoadingPool(true)
    try {
      const account = await wallet.connect()
      if (account) {
        setAddress(account)
        await openContext(account)
      }
    } finally {
      setLoadingPool(false)
    }
  }

  function scrub(price: number) {
    setCursor(Math.min(basis.domain[1], Math.max(basis.domain[0], price)))
  }

  const poolPrice = `${measure.format(basis.spot)} ${quote}`
  const walletBasis =
    basis.market === 'sepolia' &&
    !changesContext &&
    wallet.identity?.chain === sepoliaChain &&
    Boolean(basis.account) &&
    basis.account?.toLowerCase() === wallet.identity.account?.toLowerCase()
  const provenance =
    basis.provenance === 'synthetic'
      ? 'Synthetic balances · Evaluation only'
      : walletBasis
        ? 'Connected Sepolia wallet'
        : basis.balances === 'account'
          ? 'Read-only account balances · Evaluation only'
          : 'Example balances · Evaluation only'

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
          type="button"
          className="theme"
          onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
        >
          {theme === 'light' ? 'Dark theme' : 'Light theme'}
        </button>
      </header>
      <main
        className="workspace"
        onKeyDown={(event) => {
          if (
            !(event.metaKey || event.ctrlKey) ||
            event.altKey ||
            event.key.toLowerCase() !== 'z'
          )
            return
          if (
            event.target instanceof HTMLElement &&
            event.target.matches('input, select, textarea, [contenteditable]')
          )
            return
          event.preventDefault()
          dispatch({ type: event.shiftKey ? 'redo' : 'undo' })
        }}
      >
        <section className="study-header" aria-labelledby="study-name">
          <div>
            <p className="workspace-label">
              <span aria-hidden="true" />
              {basis.provenance === 'synthetic'
                ? 'Example workspace'
                : 'Live pool snapshot'}
            </p>
            <h1 id="study-name">
              {basis.market === 'concavity' && name === 'The Commons'
                ? 'Concavity example'
                : name}
            </h1>
            <p className="study-provenance">{provenance}</p>
          </div>
          <dl className="pool-metadata">
            <div>
              <dt>Pair</dt>
              <dd>
                {basis.base.symbol} / {quote}
              </dd>
            </div>
            <div>
              <dt>Pool price</dt>
              <dd data-testid="pool-price">{poolPrice}</dd>
            </div>
            <div>
              <dt>Pool fee</dt>
              <dd>
                {basis.feePpm === null
                  ? 'Unsupported'
                  : basis.feePpm / 10000 + '%'}
              </dd>
            </div>
            <div>
              <dt>Tick spacing</dt>
              <dd>{basis.tickSpacing}</dd>
            </div>
            {basis.observedAt && (
              <div>
                <dt>{expired ? 'Expired snapshot' : 'Observed'}</dt>
                <dd>
                  <time dateTime={basis.observedAt}>
                    {new Date(basis.observedAt).toLocaleTimeString()}
                  </time>
                </dd>
              </div>
            )}
          </dl>
        </section>
        <div className="study-toolbar inline-controls">
          <div className="toolbar-buttons">
            <button
              ref={startDesign}
              className="quiet-action primary-action"
              type="button"
              onClick={() => presetDialog.current?.showModal()}
            >
              Start design
            </button>
            <button
              className="quiet-action"
              type="button"
              disabled={!history.past.length}
              onClick={() => dispatch({ type: 'undo' })}
            >
              Undo
            </button>
            <button
              className="quiet-action"
              type="button"
              disabled={!history.future.length}
              onClick={() => dispatch({ type: 'redo' })}
            >
              Redo
            </button>
          </div>
          <details className="context-control">
            <summary>Pool context</summary>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                void openContext()
              }}
            >
              <fieldset disabled={loadingPool}>
                <label className="field">
                  <span>Study pool</span>
                  <select
                    value={market}
                    onChange={(event) => {
                      const selection = event.currentTarget.value
                      if (
                        selection === 'example' ||
                        selection === 'concavity' ||
                        selection === 'sepolia' ||
                        selection === 'hedera'
                      )
                        setMarket(selection)
                    }}
                  >
                    <option value="example">Example</option>
                    <option value="concavity">Concavity example</option>
                    <option value="sepolia">
                      Sepolia · Uniswap v4 · WETH / USDC
                    </option>
                    <option value="hedera">
                      Hedera Testnet · SaucerSwap V2 · WHBAR / SAUCE
                    </option>
                  </select>
                </label>
                {live && (
                  <>
                    {market === 'sepolia' && (
                      <button
                        type="button"
                        className="quiet-action"
                        onClick={() => void connectWallet()}
                      >
                        {walletBasis
                          ? 'Use connected wallet'
                          : 'Connect wallet'}
                      </button>
                    )}
                    <label className="field">
                      <span>EVM account address (optional)</span>
                      <input
                        value={address}
                        onChange={(event) =>
                          setAddress(event.currentTarget.value)
                        }
                        autoComplete="off"
                        placeholder="0x…"
                      />
                    </label>
                    <label className="pin-label">
                      <input
                        type="checkbox"
                        checked={invert}
                        onChange={(event) =>
                          setInvert(event.currentTarget.checked)
                        }
                      />{' '}
                      Reverse base and quote
                    </label>
                  </>
                )}
                <p>
                  {changesContext
                    ? 'Opening this context starts a new study.'
                    : basis.reference}
                </p>
                <button type="submit" className="quiet-action">
                  {!changesContext && live
                    ? 'Refresh pool data'
                    : 'Open context'}
                </button>
              </fieldset>
              <p aria-live="polite">
                {loadingPool
                  ? 'Reading pool data'
                  : poolMessage || (market === 'sepolia' ? wallet.message : '')}
              </p>
            </form>
          </details>
        </div>
        <WalletExecution
          account={wallet.identity?.account}
          chain={wallet.identity?.chain}
          design={
            walletBasis && plan?.positions.length
              ? { basis, plan, study, name }
              : undefined
          }
        />
        <dialog
          ref={presetDialog}
          className="preset-dialog"
          aria-labelledby="template-title"
          onClose={() => startDesign.current?.focus()}
        >
          <div className="inline-controls">
            <h2 id="template-title">Start design</h2>
            <button
              className="quiet-action"
              type="button"
              onClick={() => presetDialog.current?.close()}
            >
              Close
            </button>
          </div>
          {history.past.length > 0 && (
            <p>
              A template replaces the current design. Undo to restore your
              edits.
            </p>
          )}
          <div className="preset-list">
            {templates.map((template, index) => (
              <article key={template.name}>
                <h3>{template.name}</h3>
                <svg
                  className="template-preview"
                  viewBox="0 0 108 48"
                  role="img"
                  aria-label="Illustrative target"
                >
                  <path className="plot-axis" d="M 5 4 V 43 H 104" />
                  <polyline className="hold-line" points="5,40 101,5" />
                  <polyline
                    className="compiled-line"
                    points={templatePreview(index)}
                  />
                  {index === 0 && (
                    <path className="range-area" d="M 12 41 V 35 H 95 V 41 Z" />
                  )}
                  {index === 2 && (
                    <path
                      className="anchor-point"
                      d="M 5 39 H 101 V 43 H 5 Z"
                    />
                  )}
                </svg>
                <p>{template.description}</p>
                <button
                  className="quiet-action"
                  type="button"
                  aria-label={`Use ${template.name} template`}
                  onClick={() => useTemplate(template.name)}
                >
                  Use template
                </button>
              </article>
            ))}
          </div>
          <button
            className="quiet-action"
            type="button"
            onClick={() => useTemplate('Manual study')}
          >
            Start blank
          </button>
        </dialog>
        <div className="studio-grid">
          <section aria-label="Study canvas" className="min-w-0">
            <Plots
              basis={basis}
              study={study}
              plan={visiblePlan}
              stale={!plan && Boolean(visiblePlan)}
              wall={wall}
              selected={selectedPoint?.id ?? ''}
              cursor={cursor}
              onDrag={(id, target) => editPoint(id, { target }, id + '-drag')}
              onDragState={(active) => {
                setDragging(active)
                if (!active) dispatch({ type: 'endEdit' })
              }}
              onSelect={setSelected}
              onScrub={scrub}
            />
            {wall && (
              <section className="wall-notice" aria-label="The Wall">
                <h2>The Wall</h2>
                <p>
                  {wall.rule} sets a {wall.side} of{' '}
                  <strong>
                    {measure.format(wall.limit)} {quote}
                  </strong>{' '}
                  at price {measure.format(wall.price)}. Attempted{' '}
                  {measure.format(wall.attempted)} {quote} ·{' '}
                  {measure.format(Math.abs(wall.attempted - wall.limit))}{' '}
                  {quote} {wall.side === 'maximum' ? 'above' : 'below'} the
                  limit.
                </p>
                {wall.guides.length > 0 && (
                  <p>
                    Reference checkpoints at{' '}
                    {wall.guides
                      .map((p) => measure.format(p.price))
                      .join(' and ')}
                    .
                  </p>
                )}
                <div className="toolbar-buttons">
                  <button
                    type="button"
                    className="quiet-action"
                    onClick={() => {
                      editPoint(wall.id, {
                        target: editable(Math.max(0, wall.limit)),
                      })
                      setSelected(wall.id)
                    }}
                  >
                    Use limit
                  </button>
                  {wall.guides.some((guide) => guide.price !== basis.spot) && (
                    <button
                      type="button"
                      className="quiet-action"
                      onClick={() => {
                        const pin = study.checkpoints.find((p) =>
                          wall.guides.some((guide) => guide.price === p.price),
                        )
                        if (pin) {
                          setSelected(pin.id)
                          requestAnimationFrame(() =>
                            document
                              .querySelector<HTMLInputElement>(
                                '.point-editor input[type="checkbox"]',
                              )
                              ?.focus(),
                          )
                        }
                      }}
                    >
                      Edit pinned checkpoints
                    </button>
                  )}
                </div>
              </section>
            )}
            {plan ? (
              <>
                <Inventory basis={basis} plan={plan} cursor={cursor} />
                {compilation.active?.result && (
                  <PlanDetails
                    basis={basis}
                    plan={plan}
                    previous={before}
                    result={compilation.active.result}
                  />
                )}
              </>
            ) : (
              <p className="inventory empty-inventory">
                Modeled inventory appears after the current design compiles.
              </p>
            )}
          </section>
          <aside className="inspector" aria-labelledby="mandate-heading">
            <div className="inspector-heading">
              <h2 id="mandate-heading">Mandate</h2>
              <span>
                {basis.account ? 'Account balances' : 'Example balances'}
              </span>
            </div>
            <dl className="balances">
              <div>
                <dt>Starting base</dt>
                <dd>
                  {measure.format(tokenAmount(basis.base))} {basis.base.symbol}
                </dd>
              </div>
              <div>
                <dt>Starting quote</dt>
                <dd>
                  {measure.format(tokenAmount(basis.quote))} {quote}
                </dd>
              </div>
              {basis.gas && (
                <div>
                  <dt>Native gas balance</dt>
                  <dd>
                    {measure.format(Number(basis.gas.amount))}{' '}
                    {basis.gas.symbol}
                  </dd>
                </div>
              )}
            </dl>
            <div className="form-section">
              <AmountField
                label="Quote reserve minimum"
                value={study.reserve}
                unit={quote}
                onChange={(reserve) =>
                  edit((current) => ({ ...current, reserve }), 'reserve')
                }
                onBlur={() => dispatch({ type: 'endEdit' })}
              />
            </div>
            <Checkpoints
              basis={basis}
              points={study.checkpoints}
              plan={plan}
              selected={selectedPoint?.id ?? ''}
              select={setSelected}
              edit={editPoint}
              add={addPoint}
              remove={(pointId) => {
                edit((current) => ({
                  ...current,
                  checkpoints: current.checkpoints.filter(
                    ({ id }) => id !== pointId,
                  ),
                }))
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLButtonElement>('.point-select')
                    ?.focus(),
                )
              }}
              endEdit={() => dispatch({ type: 'endEdit' })}
            />
            <Capacity
              basis={basis}
              depth={study.depth}
              change={(depth, key) =>
                edit((current) => ({ ...current, depth }), key)
              }
              endEdit={() => dispatch({ type: 'endEdit' })}
            />
            <Resolution
              result={compilation.active?.result}
              ceiling={study.ceiling}
              change={(ceiling) =>
                edit((current) =>
                  current.ceiling === ceiling
                    ? current
                    : { ...current, ceiling },
                )
              }
            />
            <CompileStatus
              active={problem}
              plan={plan}
              ceiling={study.ceiling}
              validation={compilation.validation}
              retry={() => dispatch({ type: 'retry' })}
              pause={dragging}
            />
          </aside>
        </div>
      </main>
    </>
  )
}
