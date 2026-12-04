import { useEffect, useReducer, useRef, useState } from 'react'
import {
  example,
  holdValue,
  tokenAmount,
} from '../../../packages/contracts/compile.ts'
import type {
  Failure,
  Snapshot,
  Study,
} from '../../../packages/contracts/compile.ts'
import {
  bindBlueprint,
  createBlueprint,
  emptyPreferences,
} from '../../../packages/contracts/blueprint.ts'
import type { Blueprint } from '../../../packages/contracts/blueprint.ts'
import { checkpointWall } from '../../../packages/contracts/geometry.ts'
import { committeeRequest } from '../../../packages/contracts/committee.ts'
import type { Preferences } from '../../../packages/contracts/committee.ts'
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
  CommitteeResults,
  MandateDraft,
  MandatePreferences,
  depthLabel,
  overlayFor,
} from './committee.tsx'
import { useCommittee } from './committee-state.ts'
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
import {
  BlueprintSheet,
  clearBlueprintLink,
  linkedBlueprint,
  readBlueprintFile,
} from './blueprint.tsx'
import type { BlueprintView } from './blueprint.tsx'
import { choiceFor, loadStudy, readBasis, saveStudy } from './study-storage.ts'
import type { SavedStudy } from './study-storage.ts'
import { AgentSheet, useAgent } from './agent.tsx'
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
  const [invert, setInvert] = useState(choiceFor(basis).invert)
  const wallet = useWallet()
  const agent = useAgent()
  const [agentMode, setAgentMode] = useState<'activity' | 'authorize'>()
  const [loadingPool, setLoadingPool] = useState(false)
  const [poolMessage, setPoolMessage] = useState('')
  const [storageReady, setStorageReady] = useState(false)
  const [recovery, setRecovery] = useState<SavedStudy>()
  const [storageMessage, setStorageMessage] = useState('')
  const [blueprintView, setBlueprintView] = useState<BlueprintView>()
  const [importMessage, setImportMessage] = useState('')
  const importInput = useRef<HTMLInputElement>(null)
  const [history, dispatch] = useReducer(
    historyReducer,
    {
      name: restored
        ? (templates.find(({ name }) => name === restored.name)?.name ??
          'Manual study')
        : 'The Commons',
      study: restored?.study ?? fromTemplate(example, 'The Commons'),
      preferences: emptyPreferences,
    },
    createHistory,
  )
  const { study, name, preferences } = history.present
  const [selected, setSelected] = useState('left')
  const [dragging, setDragging] = useState(false)
  const [cursor, setCursor] = useState(basis.spot)
  const presetDialog = useRef<HTMLDialogElement>(null)
  const startDesign = useRef<HTMLButtonElement>(null)
  const committeeButton = useRef<HTMLButtonElement>(null)
  const descriptionField = useRef<HTMLTextAreaElement>(null)
  const preferencesForm = useRef<HTMLDivElement>(null)
  const [committeeOpen, setCommitteeOpen] = useState(false)
  const [committeeTab, setCommitteeTab] = useState<'design' | 'compare'>(
    'compare',
  )
  const [description, setDescription] = useState('')
  const [viewPlan, setViewPlan] = useState<{ runId: string; planId: string }>()
  const [comparePlan, setComparePlan] = useState<{
    runId: string
    planId: string
  }>()
  const committee = useCommittee(committeeOpen)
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
    dragging || expired || !storageReady,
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
  const run = committee.entry
  const staleRun = Boolean(
    run &&
    (expired ||
      run.request.design.snapshotId !== basis.id ||
      run.request.design.revision !== history.revision ||
      JSON.stringify(run.request.preferences) !== JSON.stringify(preferences)),
  )
  const decided =
    run?.decision?.kind === 'SELECT' || run?.decision?.kind === 'HOLD'
      ? run.decision.planId
      : undefined
  const activeId =
    run && viewPlan?.runId === run.id
      ? viewPlan.planId
      : (decided ?? run?.proposals[0]?.planId ?? run?.plans.at(-1)?.planId)
  const comparisonId =
    run && comparePlan?.runId === run.id && comparePlan.planId !== activeId
      ? comparePlan.planId
      : undefined
  const overlays =
    committeeOpen && run && !staleRun
      ? [activeId, comparisonId].flatMap((id) => {
          const allocation = run.plans.find(({ planId }) => planId === id)
          return allocation ? [overlayFor(run, allocation)] : []
        })
      : []
  const walletCandidate = committeeOpen
    ? !staleRun && run?.status === 'complete' && run.decision?.kind === 'SELECT'
      ? run.plans.find(({ planId }) => planId === decided)
      : undefined
    : plan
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

  useEffect(() => {
    const controller = new AbortController()
    async function restore() {
      try {
        const saved = await loadStudy()
        if (!saved || controller.signal.aborted) return
        const { market, address, invert } = saved.context
        setMarket(market)
        setAddress(address ?? '')
        setInvert(invert)
        try {
          const next = await readBasis(saved.context, controller.signal)
          if (!controller.signal.aborted) restoreHistory(saved, next)
        } catch {
          if (!controller.signal.aborted) {
            setRecovery(saved)
            setPoolMessage('Saved pool unavailable. Open the context to retry.')
          }
        }
      } catch {
        if (!controller.signal.aborted)
          setStorageMessage('Local study storage is unavailable.')
      } finally {
        if (!controller.signal.aborted) setStorageReady(true)
      }
    }
    void restore()
    return () => controller.abort()
  }, [])

  const { past, present, future } = history
  useEffect(() => {
    if (!storageReady || recovery || dragging || storageMessage) return
    void saveStudy({
      version: 1,
      context: choiceFor(basis),
      history: { past, present, future },
      selected,
    }).catch(() =>
      setStorageMessage('Study could not be saved on this device.'),
    )
  }, [
    storageReady,
    recovery,
    dragging,
    storageMessage,
    basis,
    past,
    present,
    future,
    selected,
  ])

  useEffect(() => {
    function openLink() {
      try {
        const design = linkedBlueprint()
        if (design) {
          setBlueprintView({ kind: 'import', design })
          setImportMessage('')
        }
      } catch (error) {
        clearBlueprintLink()
        setImportMessage(
          error instanceof Error ? error.message : 'Invalid blueprint link.',
        )
      }
    }
    openLink()
    window.addEventListener('hashchange', openLink)
    return () => window.removeEventListener('hashchange', openLink)
  }, [])

  function restoreHistory(saved: SavedStudy, next: Snapshot) {
    setBasis(next)
    setCursor(next.spot)
    dispatch({ type: 'restore', history: saved.history })
    setSelected(saved.selected)
    setRecovery(undefined)
  }

  function setPreferences(next: Preferences) {
    dispatch({
      type: 'edit',
      change: (current) => ({
        ...current,
        preferences: next,
        source: undefined,
      }),
    })
  }

  function edit(update: (current: Study) => Study, key?: string) {
    dispatch({
      type: 'edit',
      key,
      change: (current) => {
        const next = update(current.study)
        return next === current.study
          ? current
          : { ...current, study: next, source: undefined }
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
    let pointId: string
    do pointId = 'point-' + ++id.current
    while (study.checkpoints.some((point) => point.id === pointId))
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
      change: (current) => ({
        name: choice,
        study: fromTemplate(basis, choice),
        preferences: current.preferences,
      }),
    })
    setSelected('left')
    presetDialog.current?.close()
  }

  function applyBasis(next: Snapshot, preserve: boolean) {
    setBasis(next)
    setCursor(next.spot)
    if (!preserve) {
      dispatch({
        type: 'reset',
        design: {
          name: 'The Commons',
          study: fromTemplate(next, 'The Commons'),
          preferences: emptyPreferences,
        },
      })
      setSelected(next.market === 'concavity' ? 'attempt' : 'left')
    }
  }

  async function openContext(account = address.trim()) {
    if (!storageReady) return
    setPoolMessage('')
    setLoadingPool(true)
    try {
      const choice = {
        market,
        invert: live && invert,
        address: live && account ? account : undefined,
      }
      const next = await readBasis(choice)
      if (
        recovery &&
        recovery.context.market === next.market &&
        recovery.context.invert === choiceFor(next).invert &&
        (recovery.context.address ?? '').toLowerCase() ===
          (next.account ?? '').toLowerCase()
      ) {
        restoreHistory(recovery, next)
        return
      }
      if (next.id === basis.id) return
      const preserve =
        basis.market === next.market &&
        basis.base.symbol === next.base.symbol &&
        basis.account === next.account
      const { source, units } = history.present
      if (!preserve && units) {
        const design =
          source ??
          createBlueprint(
            name,
            study,
            preferences,
            basis,
            units,
            selectedPoint?.id,
          )
        setBlueprintView({ kind: 'import', design, next })
        return
      }
      setRecovery(undefined)
      applyBasis(next, preserve)
    } catch (error) {
      setPoolMessage(
        live && account && !/^0x[0-9a-fA-F]{40}$/.test(account)
          ? 'Enter a valid EVM address.'
          : error instanceof Error && error.name === 'ZodError'
            ? 'Check the study fields before changing its context.'
            : 'Pool or study translation unavailable. Retry.',
      )
    } finally {
      setLoadingPool(false)
    }
  }

  function openBlueprint(design: Blueprint, next: Snapshot) {
    const bound = bindBlueprint(design, next)
    const choice = choiceFor(next)
    setBasis(next)
    setMarket(choice.market)
    setInvert(choice.invert)
    setAddress(choice.address ?? '')
    setCursor(next.spot)
    setPoolMessage('')
    setImportMessage('')
    setRecovery(undefined)
    setCommitteeOpen(false)
    setSelected(design.selected ?? bound.study.checkpoints[0]?.id ?? '')
    dispatch({
      type: 'reset',
      design: {
        ...bound,
        name: design.name,
        units: design.units,
        source: design,
      },
    })
    closeBlueprint()
  }

  function closeBlueprint() {
    clearBlueprintLink()
    setBlueprintView(undefined)
  }

  async function importFile(file: File) {
    try {
      const design = await readBlueprintFile(file)
      setImportMessage('')
      presetDialog.current?.close()
      setBlueprintView({ kind: 'import', design })
    } catch (error) {
      setImportMessage(
        error instanceof Error ? error.message : 'Blueprint could not be read.',
      )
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
  const agentBasis =
    basis.market === 'hedera' &&
    !changesContext &&
    Boolean(agent.session) &&
    basis.account?.toLowerCase() === agent.session?.info.address.toLowerCase()
  const provenance =
    basis.provenance === 'synthetic'
      ? 'Synthetic balances · Evaluation only'
      : walletBasis
        ? 'Connected Sepolia wallet'
        : agentBasis
          ? 'Connected Hedera operator'
          : basis.balances === 'account'
            ? 'Read-only account balances · Evaluation only'
            : 'Example balances · Evaluation only'

  const submission = committeeRequest.safeParse({
    schemaVersion: 1,
    design: {
      ...study,
      schemaVersion: 2,
      snapshotId: basis.id,
      revision: history.revision,
    },
    preferences,
  })
  const draft =
    committee.draft?.snapshotId === basis.id &&
    committee.draft.revision === history.revision
      ? committee.draft.value
      : undefined
  const canAuthorize =
    agentBasis &&
    submission.success &&
    !expired &&
    Boolean(committee.availability?.enabled) &&
    !committee.task &&
    run?.status !== 'running' &&
    !draft

  function openCommittee() {
    presetDialog.current?.close()
    setCommitteeOpen(true)
    setCommitteeTab('compare')
    requestAnimationFrame(() => descriptionField.current?.focus())
  }

  function closeCommittee(field?: string) {
    setCommitteeOpen(false)
    requestAnimationFrame(() => {
      const selector = {
        checkpoints: '.point-select',
        reserve: '#studio-reserve input',
        depth: '#studio-depth select',
        ceiling: '.detents button',
        priority: '#committee-priorities select',
        payoffLatitude: '#committee-priorities input',
      }[field ?? '']
      if (selector) {
        const target = document.querySelector<HTMLElement>(selector)
        if (target) {
          target.focus()
          return
        }
      }
      committeeButton.current?.focus()
    })
  }

  function applyDraft() {
    if (!draft) return
    const checkpoints = draft.checkpoints?.map((point) => ({
      ...point,
      id: 'point-' + ++id.current,
    }))
    dispatch({
      type: 'edit',
      change: (current) => ({
        ...current,
        source: undefined,
        study: {
          ...current.study,
          reserve: draft.reserve ?? current.study.reserve,
          ceiling: draft.ceiling ?? current.study.ceiling,
          depth: draft.depth ?? current.study.depth,
          checkpoints: checkpoints ?? current.study.checkpoints,
        },
        preferences: {
          priority: draft.priority ?? current.preferences.priority,
          payoffLatitude:
            draft.payoffLatitude ?? current.preferences.payoffLatitude,
          unresolved: draft.unresolved,
        },
      }),
    })
    committee.setDraft(undefined)
    closeCommittee('priority')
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
        <div className="inline-controls">
          <a className="quiet-action" href="/evidence/index.html">
            Evidence
          </a>
          <button
            type="button"
            className="theme"
            onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
          >
            {theme === 'light' ? 'Dark theme' : 'Light theme'}
          </button>
        </div>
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
            {(storageMessage ||
              (importMessage && !presetDialog.current?.open)) && (
              <p role="status">{storageMessage || importMessage}</p>
            )}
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
              disabled={!storageReady}
              onClick={() => setBlueprintView({ kind: 'share' })}
            >
              Share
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
            <button
              ref={committeeButton}
              className="quiet-action"
              type="button"
              onClick={() =>
                committeeOpen ? closeCommittee() : openCommittee()
              }
            >
              {committeeOpen ? 'Back to design' : 'Convene Committee'}
            </button>
            {agent.enabled && (
              <button
                type="button"
                className="quiet-action"
                onClick={() => setAgentMode('activity')}
              >
                Hedera activity
              </button>
            )}
          </div>
          <details className="context-control">
            <summary>Pool context</summary>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                void openContext()
              }}
            >
              <fieldset disabled={loadingPool || !storageReady}>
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
                    {market === 'hedera' && agent.enabled && (
                      <button
                        type="button"
                        className="quiet-action"
                        onClick={() => {
                          const operator = agent.session?.info.address
                          if (!operator) setAgentMode('activity')
                          else {
                            setAddress(operator)
                            void openContext(operator)
                          }
                        }}
                      >
                        {agent.session
                          ? 'Use Hedera operator account'
                          : 'Connect Hedera operator'}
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
                    ? history.present.units
                      ? 'Review the blueprint translation for this context.'
                      : recovery
                        ? 'Open the saved context to restore your study.'
                        : 'Opening this context starts a new study.'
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
            walletBasis && walletCandidate?.positions.length
              ? { basis, plan: walletCandidate, study, name }
              : undefined
          }
        />
        {agent.enabled && (
          <AgentSheet
            agent={agent}
            mode={agentMode}
            close={() => setAgentMode(undefined)}
            basis={basis}
            plan={plan}
            reserve={study.reserve}
            canAuthorize={canAuthorize}
            authorize={(envelope, code) => {
              if (submission.success && canAuthorize)
                void committee.convene(submission.data, { envelope, code })
            }}
          />
        )}
        <dialog
          ref={presetDialog}
          className="preset-dialog"
          aria-labelledby="template-title"
          onClose={() => {
            if (!committeeOpen && !blueprintView) startDesign.current?.focus()
          }}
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
          <button
            className="quiet-action"
            type="button"
            onClick={openCommittee}
          >
            Describe mandate
          </button>
          <button
            className="quiet-action"
            type="button"
            disabled={!storageReady}
            onClick={() => importInput.current?.click()}
          >
            Import blueprint
          </button>
          <input
            ref={importInput}
            type="file"
            accept=".contour,application/json"
            aria-label="Blueprint file"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void importFile(file)
            }}
          />
          {importMessage && <p role="status">{importMessage}</p>}
        </dialog>
        {storageReady && blueprintView && (
          <BlueprintSheet
            key={
              blueprintView.kind === 'share'
                ? 'share'
                : JSON.stringify(blueprintView.design) +
                  (blueprintView.next?.id ?? '')
            }
            view={blueprintView}
            basis={basis}
            design={history.present}
            selection={selectedPoint?.id}
            onClose={closeBlueprint}
            onOpen={openBlueprint}
          />
        )}
        {committeeOpen && (
          <fieldset className="committee-tabs toolbar-buttons">
            <legend className="sr-only">Committee view</legend>
            {(['design', 'compare'] as const).map((view) => (
              <label key={view} className="quiet-action">
                <input
                  type="radio"
                  name="committee-view"
                  value={view}
                  checked={committeeTab === view}
                  onChange={() => setCommitteeTab(view)}
                />
                {view === 'design' ? 'Design' : 'Compare'}
              </label>
            ))}
          </fieldset>
        )}
        <div
          className="studio-grid"
          data-committee={committeeOpen ? committeeTab : undefined}
        >
          <section
            aria-label="Study canvas"
            className="min-w-0 committee-canvas"
          >
            <Plots
              basis={basis}
              study={study}
              plan={overlays[0]?.plan ?? visiblePlan}
              overlays={overlays}
              stale={!overlays.length && !plan && Boolean(visiblePlan)}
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
            {overlays[0] ? (
              <Inventory
                basis={basis}
                plan={overlays[0].plan}
                cursor={cursor}
              />
            ) : plan ? (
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
          {committeeOpen ? (
            <aside
              className="inspector committee-inspector"
              aria-labelledby="committee-heading"
            >
              <div className="inspector-heading">
                <h2 id="committee-heading">Liquidity Committee</h2>
              </div>
              <form
                className="form-section"
                onSubmit={(event) => {
                  event.preventDefault()
                  void committee.interpret(
                    description,
                    basis.id,
                    history.revision,
                  )
                }}
              >
                <label className="field">
                  <span>Describe mandate</span>
                  <textarea
                    ref={descriptionField}
                    value={description}
                    maxLength={1200}
                    rows={3}
                    onChange={(event) =>
                      setDescription(event.currentTarget.value)
                    }
                  />
                </label>
                {committee.availability?.accessCode && (
                  <label className="field">
                    <span>Committee access code</span>
                    <input
                      type="password"
                      autoComplete="off"
                      value={committee.code}
                      onChange={(event) =>
                        committee.setCode(event.currentTarget.value)
                      }
                    />
                  </label>
                )}
                <button
                  type="submit"
                  className="quiet-action"
                  disabled={
                    !committee.availability?.enabled ||
                    Boolean(committee.task) ||
                    run?.status === 'running' ||
                    expired ||
                    description.trim().length < 8
                  }
                >
                  {committee.task === 'parse' ? 'Interpreting…' : 'Interpret'}
                </button>
                {committee.availability?.enabled === false && (
                  <p>Committee unavailable. Continue with the manual design.</p>
                )}
              </form>
              {draft && (
                <MandateDraft
                  draft={draft}
                  basis={basis}
                  apply={applyDraft}
                  dismiss={() => committee.setDraft(undefined)}
                />
              )}
              <div ref={preferencesForm}>
                <MandatePreferences
                  preferences={preferences}
                  quote={quote}
                  change={setPreferences}
                />
              </div>
              <section className="form-section committee-brief">
                <h3>Confirm mandate</h3>
                <p>
                  {study.reserve} {quote} required reserve · {study.ceiling}{' '}
                  positions maximum
                </p>
                <p>{depthLabel(study.depth, basis)}</p>
                <details>
                  <summary>Checkpoints and balances</summary>
                  <p>
                    {measure.format(tokenAmount(basis.base))}{' '}
                    {basis.base.symbol} ·{' '}
                    {measure.format(tokenAmount(basis.quote))} {quote}
                  </p>
                  <ul>
                    {study.checkpoints.map((point) => (
                      <li key={point.id}>
                        {point.target} {quote} at {measure.format(point.price)}{' '}
                        ·{' '}
                        {point.pinned
                          ? `Required ± ${point.tolerance} ${quote}`
                          : 'Soft target'}
                      </li>
                    ))}
                  </ul>
                </details>
                <div className="toolbar-buttons">
                  <button
                    type="button"
                    className="quiet-action primary-action"
                    disabled={
                      !submission.success ||
                      expired ||
                      !committee.availability?.enabled ||
                      Boolean(committee.task) ||
                      run?.status === 'running' ||
                      Boolean(draft)
                    }
                    onClick={() => {
                      if (submission.success)
                        void committee.convene(submission.data)
                    }}
                  >
                    {committee.task === 'convene'
                      ? 'Convening…'
                      : 'Confirm and convene'}
                  </button>
                  {agentBasis && (
                    <button
                      type="button"
                      className="quiet-action"
                      disabled={!canAuthorize}
                      onClick={() => setAgentMode('authorize')}
                    >
                      Authorize agent execution
                    </button>
                  )}

                  <button
                    type="button"
                    className="quiet-action"
                    onClick={() => closeCommittee('checkpoints')}
                  >
                    Edit mandate
                  </button>
                </div>
                {!submission.success && (
                  <p>{submission.error.issues[0]?.message}</p>
                )}
                {committee.message && <p role="status">{committee.message}</p>}
                {committee.pollingPaused && (
                  <div role="status">
                    <p>{committee.pollingPaused}</p>
                    <button
                      type="button"
                      className="quiet-action"
                      onClick={committee.retryPolling}
                    >
                      Retry updates
                    </button>
                  </div>
                )}
              </section>
              {run && (
                <CommitteeResults
                  run={run}
                  stale={staleRun}
                  walletReview={walletBasis}
                  active={activeId}
                  comparison={comparisonId}
                  select={(planId) => setViewPlan({ runId: run.id, planId })}
                  compare={(planId) =>
                    setComparePlan(
                      planId ? { runId: run.id, planId } : undefined,
                    )
                  }
                  clarify={(field) => {
                    if (field === 'priority' || field === 'payoffLatitude')
                      preferencesForm.current
                        ?.querySelector<HTMLElement>(
                          field === 'priority' ? 'select' : 'input',
                        )
                        ?.focus()
                    else closeCommittee(field)
                  }}
                />
              )}
            </aside>
          ) : (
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
                    {measure.format(tokenAmount(basis.base))}{' '}
                    {basis.base.symbol}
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
              <div className="form-section" id="studio-reserve">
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
              <div id="studio-depth">
                <Capacity
                  basis={basis}
                  depth={study.depth}
                  change={(depth, key) =>
                    edit((current) => ({ ...current, depth }), key)
                  }
                  endEdit={() => dispatch({ type: 'endEdit' })}
                />
              </div>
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
              {preferences.unresolved.length > 0 && (
                <MandatePreferences
                  preferences={preferences}
                  quote={quote}
                  change={setPreferences}
                />
              )}
            </aside>
          )}
        </div>
      </main>
    </>
  )
}
