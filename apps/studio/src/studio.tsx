import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { formatUnits } from 'viem'
import { useTheme } from './theme.ts'
import type { Theme } from './theme.ts'
import {
  concavity,
  example,
  holdValue,
  tokenAmount,
} from '../../../packages/contracts/compile.ts'
import type {
  Plan,
  Snapshot,
  Study,
} from '../../../packages/contracts/compile.ts'
import { bindBlueprint } from '../../../packages/contracts/blueprint.ts'
import type { Blueprint } from '../../../packages/contracts/blueprint.ts'
import {
  checkpointWall,
  inventoryAt,
} from '../../../packages/contracts/geometry.ts'
import {
  committeeRequest,
  marketMetric,
} from '../../../packages/contracts/committee.ts'
import {
  Capacity,
  Checkpoints,
  CompileStatus,
  Inventory,
  PlanDetails,
  ReserveControl,
  Resolution,
  useSnapshotAge,
} from './mandate.tsx'
import { Plots } from './plots.tsx'
import type { RecoveryAction } from './plots.tsx'
import {
  CommitteeResults,
  MandateDraft,
  MandatePreferences,
  overlayFor,
} from './committee.tsx'
import { useCommittee } from './committee-state.ts'
import { loadRecordedSessions } from './recorded-committee.ts'
import type { RecordedSession } from './recorded-committee.ts'
import {
  createHistory,
  defaultPreferences,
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
import type { ContextChoice, SavedStudy } from './study-storage.ts'
import { AgentSheet, useAgent } from './agent.tsx'
import { WalletExecution } from './wallet.tsx'
import { latestWalletDesign, sepoliaChain, useWallet } from './wallet-state.ts'
import {
  GUIDE_STEPS,
  HelpTip,
  OnboardingStrip,
  loadGuideState,
  saveGuideState,
} from './onboarding.tsx'
import type { GuideHighlight, GuideState, GuideStepId } from './onboarding.tsx'
import {
  CommitteeIcon,
  CompassIcon,
  LayersIcon,
  MoonIcon,
  PlusIcon,
  RedoIcon,
  RefreshIcon,
  ShareIcon,
  SunIcon,
  UndoIcon,
} from './icons.tsx'

const SAMPLE_PROMPTS = [
  {
    label: 'Balanced depth + 40% reserve',
    text: 'Hold 40% quote in reserve, provide tight two-sided depth around spot with up to 3 positions.',
  },
  {
    label: 'Downside floor (2 ranges)',
    text: 'Protect downside near the lower bound and favor payoff fit within 2 positions.',
  },
  {
    label: 'Two-sided depth ≤ 1.5% move',
    text: 'Deliver quote and base capacity within 1.5% movement while retaining treasury reserve.',
  },
] as const

function parseUrlMarket(): Snapshot['market'] | undefined {
  try {
    const param = new URLSearchParams(window.location.search).get('market')
    if (param === 'draft' || param === 'example') return 'example'
    if (param === 'concavity') return 'concavity'
    if (param === 'sepolia') return 'sepolia'
    if (param === 'hedera') return 'hedera'
  } catch {
    // Ignore malformed browser query state.
  }
  return undefined
}

function parseUrlPreset(): Template | undefined {
  try {
    const param = new URLSearchParams(window.location.search).get('preset')
    if (param === 'commons') return 'The Commons'
    if (param === 'staircase') return 'The Staircase'
    if (param === 'anchor') return 'The Anchor'
  } catch {
    // Ignore malformed browser query state.
  }
  return undefined
}

function readInitialHash(): { design?: Blueprint; error: string } {
  try {
    return { design: linkedBlueprint(), error: '' }
  } catch (err) {
    return {
      error:
        err instanceof Error ? err.message : 'Blueprint link is malformed.',
    }
  }
}

function initialSelected(basis: Snapshot, study: Study) {
  if (basis.market === 'concavity') {
    const attempt = study.checkpoints.find((point) => point.id === 'attempt')
    if (attempt) return attempt.id
  }
  return (
    [...study.checkpoints].sort((a, b) => a.price - b.price)[0]?.id ?? 'left'
  )
}

function templateSvgPoints(basis: Snapshot, name: Template) {
  const draft = fromTemplate(basis, name)
  const [lo, hi] = basis.domain
  const points = [
    ...draft.checkpoints.map((p) => ({
      price: p.price,
      value: Number(p.target),
    })),
    { price: basis.spot, value: holdValue(basis, basis.spot) },
  ].sort((a, b) => a.price - b.price)
  const loVal = holdValue(basis, lo)
  const hiVal = holdValue(basis, hi)
  const minVal = Math.min(loVal, ...points.map((p) => p.value))
  const maxVal = Math.max(hiVal, ...points.map((p) => p.value), minVal + 1)
  const mapX = (p: number) => 8 + ((p - lo) / Math.max(1e-9, hi - lo)) * 92
  const mapY = (v: number) =>
    41 - ((v - minVal) / Math.max(1e-9, maxVal - minVal)) * 33
  return {
    hold: `${mapX(lo).toFixed(1)},${mapY(loVal).toFixed(1)} ${mapX(hi).toFixed(1)},${mapY(hiVal).toFixed(1)}`,
    curve: points
      .map((pt) => `${mapX(pt.price).toFixed(1)},${mapY(pt.value).toFixed(1)}`)
      .join(' '),
    spotX: mapX(basis.spot).toFixed(1),
    spotY: mapY(holdValue(basis, basis.spot)).toFixed(1),
  }
}

export type StudioProps = {
  onNavigate?: (to: string) => void
  theme?: Theme
  onToggleTheme?: () => void
}

export function Studio({
  onNavigate,
  theme: controlledTheme,
  onToggleTheme,
}: StudioProps = {}) {
  const [localTheme, toggleLocalTheme] = useTheme(controlledTheme === undefined)
  const theme = controlledTheme ?? localTheme
  const toggleTheme = onToggleTheme ?? toggleLocalTheme
  const [restored] = useState(latestWalletDesign)
  const [urlMarket] = useState(parseUrlMarket)
  const [urlPreset] = useState(parseUrlPreset)
  const [initialHash] = useState(readInitialHash)

  const defaultBasis = restored?.basis
    ? restored.basis
    : urlMarket === 'concavity'
      ? concavity
      : example
  const shouldBootLive =
    !restored &&
    !initialHash.design &&
    !initialHash.error &&
    (!urlMarket || urlMarket === 'sepolia' || urlMarket === 'hedera')
  const targetBootMarket: 'sepolia' | 'hedera' =
    urlMarket === 'hedera' ? 'hedera' : 'sepolia'

  const [basis, setBasis] = useState<Snapshot>(defaultBasis)
  const [bootingLive, setBootingLive] = useState(shouldBootLive)
  const [liveBootError, setLiveBootError] = useState(false)
  const [market, setMarket] = useState<Snapshot['market']>(
    shouldBootLive ? targetBootMarket : defaultBasis.market,
  )
  const [contextMarket, setContextMarket] = useState<Snapshot['market']>(
    shouldBootLive ? targetBootMarket : defaultBasis.market,
  )
  const [address, setAddress] = useState(defaultBasis.account ?? '')
  const [invert, setInvert] = useState(choiceFor(defaultBasis).invert)
  const [contextInvert, setContextInvert] = useState(
    choiceFor(defaultBasis).invert,
  )

  const wallet = useWallet()
  const agent = useAgent()
  const [agentMode, setAgentMode] = useState<'activity' | 'authorize'>()
  const [loadingPool, setLoadingPool] = useState(false)
  const [poolMessage, setPoolMessage] = useState('')
  const [storageReady, setStorageReady] = useState(false)
  const [recovery, setRecovery] = useState<SavedStudy>()
  const [storageMessage, setStorageMessage] = useState('')
  const [blueprintView, setBlueprintView] = useState<BlueprintView>()
  const [importMessage, setImportMessage] = useState(initialHash.error)
  const importInput = useRef<HTMLInputElement>(null)
  const userTouchedRef = useRef(false)
  const contextDetailsRef = useRef<HTMLDetailsElement>(null)
  const bootRequest = useRef<AbortController>(null)
  const canvasRef = useRef<HTMLElement>(null)

  const [history, dispatch] = useReducer(
    historyReducer,
    undefined,
    (): ReturnType<typeof createHistory> => {
      if (restored) {
        return createHistory({
          name: restored.name as Template,
          study: restored.study,
          preferences: defaultPreferences(restored.basis),
        })
      }
      const initialTemplate: Template = urlPreset ?? 'The Commons'
      const study = fromTemplate(defaultBasis, initialTemplate)
      return createHistory({
        name: initialTemplate,
        study,
        preferences: defaultPreferences(defaultBasis),
      })
    },
  )

  const design = history.present
  const study = design.study
  const [selected, setSelected] = useState(() =>
    initialSelected(defaultBasis, history.present.study),
  )
  const [cursor, setCursor] = useState(defaultBasis.spot)
  const [dragging, setDragging] = useState(false)
  const [addMode, setAddMode] = useState(false)
  const [highlightedRange, setHighlightedRange] = useState<number | null>(null)
  const [presetOpen, setPresetOpen] = useState(false)
  const [modalMandateOpen, setModalMandateOpen] = useState(false)
  const presetDialog = useRef<HTMLDialogElement>(null)
  const [guideState, setGuideState] = useState<GuideState>(loadGuideState)
  const [activeGuideStep, setActiveGuideStep] = useState<GuideStepId | null>(
    null,
  )
  const [previousBeforeWall, setPreviousBeforeWall] =
    useState<ContextChoice | null>(null)

  const [committeeOpen, setCommitteeOpen] = useState(false)
  const [committeeView, setCommitteeView] = useState<'compare' | 'design'>(
    'compare',
  )
  const [description, setDescription] = useState('')
  const [selectedPlan, setSelectedPlan] = useState<string>()
  const [comparedPlan, setComparedPlan] = useState<string>()
  const [clarifyHint, setClarifyHint] = useState('')
  const committee = useCommittee(committeeOpen || presetOpen)

  const [recordedSessions, setRecordedSessions] = useState<RecordedSession[]>(
    [],
  )
  const [activeRecordedId, setActiveRecordedId] = useState<string>()
  const [recordedPlanId, setRecordedPlanId] = useState<string>()
  const [recordedCompareId, setRecordedCompareId] = useState<string>()

  const [applied, setApplied] = useState<{
    plan: Plan
    revision: number
    snapshotId: string
  }>()
  const appliedPlan =
    applied?.revision === history.revision && applied.snapshotId === basis.id
      ? applied.plan
      : undefined

  const compilation = useCompilation(study, history.revision, basis, dragging)
  const currentAlt = compilation.active?.result?.alternatives[study.ceiling]
  const activePlan =
    appliedPlan ?? (currentAlt?.status === 'compiled' ? currentAlt : undefined)
  const activeFailure = appliedPlan
    ? undefined
    : (compilation.active?.failure ??
      (currentAlt?.status === 'infeasible' ? currentAlt : undefined))
  const previousAlt = compilation.previous?.result?.alternatives[study.ceiling]
  const previousPlan =
    previousAlt?.status === 'compiled' ? previousAlt : undefined
  const displayedPlan = activePlan ?? (activeFailure ? undefined : previousPlan)
  const stale = !activePlan && Boolean(displayedPlan) && !activeFailure
  const snapshotExpired = useSnapshotAge(basis)

  const selectedPoint = study.checkpoints.find((p) => p.id === selected)
  const wall =
    (selectedPoint &&
      checkpointWall(basis, study.checkpoints, selectedPoint)) ||
    study.checkpoints
      .map((p) => checkpointWall(basis, study.checkpoints, p))
      .find(Boolean)
  const hasWall = Boolean(wall)

  function markGuideDone(step: GuideStepId) {
    setGuideState((current) =>
      current.completed.includes(step)
        ? current
        : { ...current, completed: [...current.completed, step] },
    )
  }

  // Persist onboarding guide state & mark wall milestone when triggered.
  useEffect(() => {
    saveGuideState(guideState)
  }, [guideState])

  useEffect(() => {
    if (hasWall) markGuideDone('wall')
  }, [hasWall])

  // Sync preset dialog open/close.
  useEffect(() => {
    const dialog = presetDialog.current
    if (!dialog) return
    if (presetOpen && !dialog.open) dialog.showModal()
    if (!presetOpen && dialog.open) dialog.close()
  }, [presetOpen])

  // Load #blueprint= import on initial mount.
  useEffect(() => {
    if (initialHash.design) {
      setBlueprintView({ kind: 'import', design: initialHash.design })
    }
  }, [initialHash.design])

  // Initial mount: restore IndexedDB study or boot live Ethereum Sepolia / Hedera snapshot.
  useEffect(() => {
    const controller = new AbortController()
    bootRequest.current = controller

    async function initialize() {
      let saved: SavedStudy | undefined
      try {
        saved = await loadStudy()
      } catch {
        // IndexedDB disabled or blocked; continue cleanly.
      }
      setStorageReady(true)
      if (controller.signal.aborted) return

      const canRestoreSaved =
        Boolean(saved) &&
        !restored &&
        !initialHash.design &&
        !initialHash.error &&
        !urlPreset &&
        (!urlMarket || saved?.context.market === urlMarket)

      if (canRestoreSaved && saved) {
        if (userTouchedRef.current) {
          setRecovery(saved)
          setBootingLive(false)
          return
        }
        const savedBasis =
          saved.context.market === 'concavity'
            ? concavity
            : saved.context.market === 'example'
              ? example
              : undefined
        dispatch({ type: 'restore', history: saved.history })
        setSelected(saved.selected)
        setMarket(saved.context.market)
        setContextMarket(saved.context.market)
        setInvert(saved.context.invert)
        setAddress(saved.context.address ?? '')
        if (savedBasis) {
          setBasis(savedBasis)
          setCursor(savedBasis.spot)
          setBootingLive(false)
          return
        }
        try {
          const live = await readBasis(saved.context, controller.signal)
          if (controller.signal.aborted) return
          setBasis(live)
          setMarket(live.market)
          setContextMarket(live.market)
          setCursor(live.spot)
          setBootingLive(false)
          setLiveBootError(false)
        } catch {
          if (controller.signal.aborted) return
          setBootingLive(false)
          setLiveBootError(true)
          setBasis(example)
          setMarket('example')
          setContextMarket('example')
          setCursor(example.spot)
        }
        return
      }

      if (!shouldBootLive) {
        setBootingLive(false)
        return
      }

      try {
        const live = await readBasis(
          { market: targetBootMarket, invert: false },
          controller.signal,
        )
        if (controller.signal.aborted) return
        setBootingLive(false)
        setLiveBootError(false)
        if (!userTouchedRef.current) applyFreshSnapshot(live)
      } catch {
        if (controller.signal.aborted) return
        setBootingLive(false)
        setLiveBootError(true)
        setMarket('example')
        setContextMarket('example')
      }
    }

    void initialize()
    return () => {
      controller.abort()
    }
  }, [
    initialHash.design,
    initialHash.error,
    restored,
    shouldBootLive,
    targetBootMarket,
    urlMarket,
    urlPreset,
  ])

  // Persist workspace to IndexedDB once user modifies or restores it.
  useEffect(() => {
    if (
      !storageReady ||
      recovery ||
      bootingLive ||
      activeRecordedId ||
      (history.revision === 0 && basis.market === 'example' && shouldBootLive)
    )
      return
    void saveStudy({
      version: 1,
      context: choiceFor(basis),
      selected,
      history: {
        present: history.present,
        past: history.past,
        future: history.future,
      },
    }).catch(() => {
      setStorageMessage('Unable to persist local workspace in browser storage.')
    })
  }, [
    storageReady,
    recovery,
    bootingLive,
    activeRecordedId,
    basis,
    selected,
    history.present,
    history.past,
    history.future,
    history.revision,
    shouldBootLive,
  ])

  // Fetch archived examples when Committee opens.
  useEffect(() => {
    if (!committeeOpen || recordedSessions.length > 0) return
    void loadRecordedSessions()
      .then(setRecordedSessions)
      .catch(() => {
        // Recorded archive optional in offline bundle.
      })
  }, [committeeOpen, recordedSessions.length])

  function applyFreshSnapshot(next: Snapshot, resetDesign = true) {
    setBasis(next)
    setMarket(next.market)
    setContextMarket(next.market)
    const choice = choiceFor(next)
    setInvert(choice.invert)
    setContextInvert(choice.invert)
    setAddress(choice.address ?? '')
    setCursor(next.spot)
    setPoolMessage('')
    setHighlightedRange(null)
    if (next.market !== 'concavity') {
      setPreviousBeforeWall(null)
    }
    if (resetDesign) {
      const templateName: Template =
        next.market === 'concavity' || history.present.name === 'Manual study'
          ? 'The Commons'
          : history.present.name
      const nextStudy = fromTemplate(next, templateName)
      dispatch({
        type: 'reset',
        design: {
          name: templateName,
          study: nextStudy,
          preferences: defaultPreferences(next),
        },
      })
      setSelected(initialSelected(next, nextStudy))
    }
  }

  async function switchContext(
    choice: ContextChoice,
    resetDesign = true,
    closePopover = true,
  ) {
    userTouchedRef.current = true
    bootRequest.current?.abort()
    setBootingLive(false)
    setLoadingPool(true)
    setPoolMessage('')
    setLiveBootError(false)
    setActiveRecordedId(undefined)
    try {
      const next = await readBasis(choice)
      applyFreshSnapshot(next, resetDesign)
      if (closePopover && contextDetailsRef.current)
        contextDetailsRef.current.open = false
    } catch (err) {
      setPoolMessage(
        err instanceof Error ? err.message : 'Pool data unavailable. Retry.',
      )
    } finally {
      setLoadingPool(false)
    }
  }

  function applyPreset(name: Template) {
    userTouchedRef.current = true
    const nextStudy = fromTemplate(basis, name)
    dispatch({
      type: 'reset',
      design: {
        name,
        study: nextStudy,
        preferences: defaultPreferences(basis),
      },
    })
    setSelected(initialSelected(basis, nextStudy))
    setCursor(basis.spot)
    setAddMode(false)
    setHighlightedRange(null)
    setPresetOpen(false)
    setModalMandateOpen(false)
    markGuideDone('shape')
  }

  function startBlank() {
    userTouchedRef.current = true
    const [lo, hi] = basis.domain
    const leftPrice = Number((lo + (basis.spot - lo) * 0.45).toPrecision(5))
    const rightPrice = Number(
      (basis.spot + (hi - basis.spot) * 0.45).toPrecision(5),
    )
    const blankStudy: Study = {
      reserve: '0',
      ceiling: 2,
      depth: { kind: 'none' },
      checkpoints: [
        {
          id: 'p1',
          price: leftPrice,
          target: editable(Number(holdValue(basis, leftPrice).toPrecision(6))),
          pinned: false,
          tolerance: '0',
        },
        {
          id: 'p2',
          price: rightPrice,
          target: editable(Number(holdValue(basis, rightPrice).toPrecision(6))),
          pinned: false,
          tolerance: '0',
        },
      ],
    }
    dispatch({
      type: 'reset',
      design: {
        name: 'Manual study',
        study: blankStudy,
        preferences: defaultPreferences(basis),
      },
    })
    setSelected('p1')
    setPresetOpen(false)
    setModalMandateOpen(false)
  }

  function editStudy(change: (current: Study) => Study, key?: string) {
    userTouchedRef.current = true
    markGuideDone('sculpt')
    dispatch({
      type: 'edit',
      key,
      change: (current) => ({ ...current, study: change(current.study) }),
    })
  }

  function endEdit() {
    dispatch({ type: 'endEdit' })
  }

  function addCheckpoint(atPrice?: number, atTarget?: number) {
    if (study.checkpoints.length >= 12) return
    const [lo, hi] = basis.domain
    const candidatePrice = atPrice
      ? Math.min(hi - 1e-6, Math.max(lo + 1e-6, Number(atPrice.toPrecision(4))))
      : undefined
    const existingPrices = new Set([
      basis.spot,
      ...study.checkpoints.map((p) => p.price),
    ])
    let price = candidatePrice ?? Number(((basis.spot + hi) / 2).toPrecision(4))
    if (existingPrices.has(price)) {
      const span = hi - lo
      for (let i = 1; i <= 18; i++) {
        const probe = Number((lo + (span * i) / 19).toPrecision(4))
        if (!existingPrices.has(probe)) {
          price = probe
          break
        }
      }
    }
    const id = 'p' + (Date.now() % 100000)
    const targetVal =
      atTarget !== undefined ? Math.max(0, atTarget) : holdValue(basis, price)
    editStudy((current) => ({
      ...current,
      checkpoints: [
        ...current.checkpoints,
        {
          id,
          price,
          target: editable(Number(targetVal.toPrecision(6))),
          pinned: false,
          tolerance: '0',
        },
      ],
    }))
    setSelected(id)
    setAddMode(false)
  }

  function removeCheckpoint(id: string) {
    editStudy((current) => ({
      ...current,
      checkpoints: current.checkpoints.filter((p) => p.id !== id),
    }))
    if (selected === id) {
      const remaining = study.checkpoints.filter((p) => p.id !== id)
      setSelected(remaining[0]?.id ?? '')
    }
  }

  function useWallLimit() {
    if (!wall) return
    editStudy((current) => ({
      ...current,
      checkpoints: current.checkpoints.map((p) =>
        p.id === wall.id
          ? { ...p, target: editable(Number(wall.limit.toPrecision(6))) }
          : p,
      ),
    }))
  }

  function applyRecovery(action: RecoveryAction) {
    if (action.kind === 'reserve') {
      editStudy((current) => ({ ...current, reserve: action.reserve }))
    } else if (action.kind === 'maxMove') {
      editStudy((current) =>
        current.depth.kind === 'trade'
          ? { ...current, depth: { ...current.depth, maxMove: action.maxMove } }
          : current,
      )
    } else if (action.kind === 'bandMinimum') {
      editStudy((current) =>
        current.depth.kind === 'band'
          ? {
              ...current,
              depth: { ...current.depth, minimum: action.minimum },
            }
          : current,
      )
    } else if (action.kind === 'ceiling') {
      editStudy((current) => ({ ...current, ceiling: action.ceiling }))
    }
  }

  function applyInferredDraft(closeStartDialog = false) {
    if (!committee.draft) return
    const draft = committee.draft.value
    userTouchedRef.current = true
    dispatch({
      type: 'edit',
      change: (current) => ({
        ...current,
        study: {
          reserve: draft.reserve ?? current.study.reserve,
          ceiling: draft.ceiling ?? current.study.ceiling,
          checkpoints: draft.checkpoints
            ? draft.checkpoints.map((point, index) => ({
                ...point,
                id: 'd' + index,
              }))
            : current.study.checkpoints,
          depth: draft.depth ?? current.study.depth,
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
    if (closeStartDialog) {
      setPresetOpen(false)
      setModalMandateOpen(false)
    }
  }

  const activeRecorded = recordedSessions.find((s) => s.id === activeRecordedId)

  const committeeMatchesCurrent =
    Boolean(committee.entry) &&
    Boolean(committee.entry?.request.design) &&
    committee.entry?.request.design.snapshotId === basis.id &&
    committee.entry?.context.spot === basis.spot &&
    committee.entry?.request.design.reserve === study.reserve &&
    committee.entry?.request.design.ceiling === study.ceiling &&
    JSON.stringify(committee.entry?.request.design.checkpoints) ===
      JSON.stringify(study.checkpoints) &&
    JSON.stringify(committee.entry?.request.design.depth) ===
      JSON.stringify(study.depth) &&
    JSON.stringify(committee.entry.request.preferences) ===
      JSON.stringify(design.preferences)

  const committeeStale = Boolean(committee.entry) && !committeeMatchesCurrent

  const canConvene =
    Boolean(committee.availability?.enabled) &&
    !committee.task &&
    !committee.draft &&
    !dragging &&
    !compilation.validation &&
    !snapshotExpired &&
    design.preferences.priority !== null &&
    design.preferences.unresolved.length === 0

  function conveneCommittee(
    authorized?: Parameters<typeof committee.convene>[1],
  ) {
    const parsed = committeeRequest.safeParse({
      schemaVersion: 1,
      design: {
        ...study,
        schemaVersion: 2,
        revision: history.revision,
        snapshotId: basis.id,
      },
      preferences: design.preferences,
    })
    if (!parsed.success) return
    setActiveRecordedId(undefined)
    void committee.convene(parsed.data, authorized)
  }

  // Active Committee run (recorded replay takes display precedence while selected).
  const visibleRun = activeRecorded?.run ?? committee.entry
  const visibleBasis = activeRecorded?.basis ?? basis
  const visibleStudy = activeRecorded
    ? activeRecorded.run.request.design
    : study
  const visibleStale = activeRecorded ? false : committeeStale

  const visibleDefaultPlanId = useMemo(() => {
    if (!visibleRun) return undefined
    const d = visibleRun.decision
    if (d && 'planId' in d) return d.planId
    return visibleRun.proposals[0]?.planId ?? visibleRun.plans[0]?.planId
  }, [visibleRun])

  const activeCommitteePlanId = activeRecorded
    ? (recordedPlanId ?? visibleDefaultPlanId)
    : (selectedPlan ?? visibleDefaultPlanId)
  const activeCommitteeCompareId = activeRecorded
    ? recordedCompareId
    : comparedPlan

  const committeeOverlays = useMemo(() => {
    if (!committeeOpen || visibleStale || !visibleRun) return []
    const items = [
      visibleRun.plans.find((p) => p.planId === activeCommitteePlanId),
      visibleRun.plans.find((p) => p.planId === activeCommitteeCompareId),
    ].filter((item): item is Plan => Boolean(item))
    return items.map((plan) => overlayFor(visibleRun, plan))
  }, [
    committeeOpen,
    visibleStale,
    visibleRun,
    activeCommitteePlanId,
    activeCommitteeCompareId,
  ])

  const canvasPlan =
    committeeOpen && activeRecorded
      ? visibleRun?.plans.find((p) => p.planId === activeCommitteePlanId)
      : displayedPlan

  const walletAccount = wallet.identity?.account
  const walletChain = wallet.identity?.chain

  const executableDesign =
    !committeeOpen &&
    !activeRecorded &&
    basis.market === 'sepolia' &&
    basis.balances === 'account' &&
    Boolean(walletAccount) &&
    walletChain === sepoliaChain &&
    Boolean(activePlan) &&
    !activeFailure &&
    !snapshotExpired &&
    !dragging &&
    !compilation.validation
      ? {
          basis,
          plan: activePlan as Plan,
          study,
          name: design.name,
        }
      : undefined

  const walletWrongNetwork =
    Boolean(walletAccount) && walletChain !== sepoliaChain

  const templateCards = useMemo(
    () =>
      templates.map((entry) => ({
        entry,
        svg: templateSvgPoints(basis, entry.name),
      })),
    [basis],
  )

  const studyHeading =
    basis.market === 'concavity' ? 'Concavity example' : design.name

  useEffect(() => {
    document.title = `${studyHeading} | Contour`
  }, [studyHeading])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      )
        return
      const key = event.key.toLowerCase()
      if (key === 'z' && !event.shiftKey) {
        if (history.past.length === 0) return
        event.preventDefault()
        dispatch({ type: 'undo' })
      } else if (
        (key === 'z' && event.shiftKey) ||
        (key === 'y' && !event.shiftKey)
      ) {
        if (history.future.length === 0) return
        event.preventDefault()
        dispatch({ type: 'redo' })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [history.past.length, history.future.length])

  const footerPlan = activeRecorded ? canvasPlan : activePlan
  const tradeMetric = footerPlan?.trades[0]

  const guideHighlight: GuideHighlight =
    !guideState.dismissed && !activeRecorded && !committeeOpen
      ? activeGuideStep === 'sculpt'
        ? 'payoff'
        : activeGuideStep === 'scrub'
          ? 'scrubber'
          : null
      : null

  function handleSelectGuideStep(step: GuideStepId | null) {
    setActiveGuideStep(step)
    if (step === 'sculpt' || step === 'scrub') {
      const targetId = step === 'sculpt' ? 'studio-payoff' : 'studio-scrubber'
      requestAnimationFrame(() => {
        const el = document.getElementById(targetId)
        if (!el) return
        const reduced = window.matchMedia?.(
          '(prefers-reduced-motion: reduce)',
        ).matches
        el.scrollIntoView({
          behavior: reduced ? 'auto' : 'smooth',
          block: 'nearest',
        })
      })
    }
  }

  return (
    <div className="app-shell">
      <header className="global-header">
        <div className="header-brand">
          <a
            href="/"
            className="wordmark wordmark-link"
            onClick={(event: MouseEvent<HTMLAnchorElement>) => {
              if (
                !onNavigate ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              ) {
                return
              }
              event.preventDefault()
              onNavigate('/')
            }}
          >
            <svg
              className="brand-mark"
              width="22"
              height="22"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path d="M3 18C8 9 13 6 21 6M3 18C9 12 14 11 21 11M3 18C9 15 15 16 21 16" />
            </svg>
            <span>contour</span>
          </a>
          <div className="study-identity">
            <h1 id="study-name">{studyHeading}</h1>
            <span className="rev-badge">rev {history.revision}</span>
            <span className="spot-pill" data-testid="pool-price">
              <span>
                {basis.base.symbol}/{basis.quote.symbol}
              </span>{' '}
              <strong>{measure.format(basis.spot)}</strong>
            </span>
            {bootingLive && (
              <span className="status-chip connecting">Connecting Sepolia</span>
            )}
            {walletAccount &&
              walletChain === sepoliaChain &&
              basis.market === 'sepolia' && (
                <span className="status-chip connecting">
                  Connected Sepolia wallet
                </span>
              )}
            {liveBootError && basis.market === 'example' && !bootingLive && (
              <span className="status-chip offline">
                Local draft
                <button
                  type="button"
                  className="chip-action"
                  onClick={() =>
                    void switchContext({ market: 'sepolia', invert: false })
                  }
                >
                  Retry Sepolia
                </button>
              </span>
            )}
          </div>
        </div>

        <div
          className="market-switcher"
          role="group"
          aria-label="Market selector"
        >
          {(
            [
              { id: 'sepolia', label: 'Sepolia v4' },
              { id: 'hedera', label: 'Hedera V2' },
              { id: 'example', label: 'Draft' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={market === item.id}
              disabled={loadingPool}
              onClick={() =>
                void switchContext({
                  market: item.id,
                  invert: item.id === market ? invert : false,
                  address:
                    item.id === 'sepolia' || item.id === 'hedera'
                      ? address || undefined
                      : undefined,
                })
              }
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="header-actions">
          <details className="context-control" ref={contextDetailsRef}>
            <summary className="quiet-action">Pool context</summary>
            <div className="context-popover">
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  void switchContext({
                    market: contextMarket,
                    invert: contextInvert,
                    address:
                      contextMarket === 'sepolia' || contextMarket === 'hedera'
                        ? address.trim() || undefined
                        : undefined,
                  })
                }}
              >
                <label className="field">
                  <span>Study pool</span>
                  <select
                    aria-label="Study pool"
                    value={contextMarket}
                    onChange={(event) => {
                      const next = event.currentTarget
                        .value as Snapshot['market']
                      setContextMarket(next)
                    }}
                  >
                    <option value="sepolia">
                      Ethereum Sepolia (Uniswap v4)
                    </option>
                    <option value="hedera">
                      Hedera Testnet (SaucerSwap V2)
                    </option>
                    <option value="example">Local draft (TOKEN/USDC)</option>
                    <option value="concavity">Concavity study</option>
                  </select>
                </label>

                {(contextMarket === 'sepolia' ||
                  contextMarket === 'hedera') && (
                  <>
                    <div className="toolbar-buttons">
                      {contextMarket === 'sepolia' && (
                        <button
                          type="button"
                          className="quiet-action"
                          onClick={() => {
                            void wallet.connect().then((connected) => {
                              if (connected) {
                                setAddress(connected)
                                void switchContext({
                                  market: 'sepolia',
                                  invert: contextInvert,
                                  address: connected,
                                })
                              }
                            })
                          }}
                        >
                          Connect wallet
                        </button>
                      )}
                      {contextMarket === 'hedera' &&
                        agent.enabled &&
                        agent.session && (
                          <button
                            type="button"
                            className="quiet-action"
                            onClick={() => {
                              const acct = agent.session?.info.address
                              if (!acct) return
                              setAddress(acct)
                              void switchContext(
                                {
                                  market: 'hedera',
                                  invert: contextInvert,
                                  address: acct,
                                },
                                true,
                                false,
                              )
                            }}
                          >
                            Use Hedera operator account
                          </button>
                        )}
                    </div>
                    {agent.session?.info &&
                      contextMarket === 'hedera' &&
                      address.toLowerCase() ===
                        agent.session.info.address.toLowerCase() && (
                        <p className="field-note">
                          Connected Hedera operator (
                          {agent.session.info.account})
                        </p>
                      )}
                    <label className="field">
                      <span>EVM account address (optional)</span>
                      <input
                        value={address}
                        placeholder="0x..."
                        autoComplete="off"
                        onChange={(event) =>
                          setAddress(event.currentTarget.value)
                        }
                      />
                    </label>
                    <label className="pin-label">
                      <input
                        type="checkbox"
                        checked={contextInvert}
                        onChange={(event) =>
                          setContextInvert(event.currentTarget.checked)
                        }
                      />
                      Reverse base and quote
                    </label>
                  </>
                )}

                <div className="toolbar-buttons">
                  <button
                    type="submit"
                    className="quiet-action primary-action"
                    disabled={loadingPool}
                  >
                    {loadingPool ? 'Loading...' : 'Open context'}
                  </button>
                </div>
              </form>
              {wallet.message && (
                <p className="field-error" role="status">
                  {wallet.message}
                </p>
              )}
              {poolMessage && (
                <p className="field-error" role="status">
                  {poolMessage}
                </p>
              )}
              <dl className="pool-metadata">
                <div>
                  <dt>Reference</dt>
                  <dd>{basis.reference}</dd>
                </div>
                <div>
                  <dt>Spot</dt>
                  <dd>
                    {measure.format(basis.spot)} {basis.quote.symbol} per{' '}
                    {basis.base.symbol}
                  </dd>
                </div>
                {basis.feePpm !== null && (
                  <>
                    <div>
                      <dt>Fee tier</dt>
                      <dd>{basis.feePpm / 10000}%</dd>
                    </div>
                    <div>
                      <dt>Tick spacing</dt>
                      <dd>{basis.tickSpacing}</dd>
                    </div>
                  </>
                )}
              </dl>
            </div>
          </details>

          <button
            type="button"
            className="quiet-action icon-action"
            aria-pressed={!guideState.dismissed}
            onClick={() => {
              if (guideState.dismissed) {
                const nextStep =
                  GUIDE_STEPS.find((s) => !guideState.completed.includes(s.id))
                    ?.id ?? 'shape'
                setGuideState((current) => ({ ...current, dismissed: false }))
                setActiveGuideStep(nextStep)
              } else {
                setGuideState((current) => ({ ...current, dismissed: true }))
                setActiveGuideStep(null)
              }
            }}
          >
            <CompassIcon size={14} />
            Guide
          </button>

          <button
            type="button"
            className="quiet-action icon-action"
            onClick={() => setBlueprintView({ kind: 'share' })}
          >
            <ShareIcon size={14} />
            Share
          </button>

          <a className="quiet-action" href="/evidence/index.html">
            Evidence
          </a>

          <button
            type="button"
            className="theme icon-action"
            aria-label={theme === 'dark' ? 'Light theme' : 'Dark theme'}
            onClick={toggleTheme}
          >
            {theme === 'dark' ? <SunIcon size={15} /> : <MoonIcon size={15} />}
          </button>
        </div>
      </header>

      <div className="instrument-toolbar">
        <div className="toolbar-buttons">
          <button
            type="button"
            className="quiet-action primary-action icon-action"
            onClick={() => setPresetOpen(true)}
          >
            <LayersIcon size={14} />
            Start design
          </button>

          <button
            type="button"
            className="quiet-action icon-action"
            aria-pressed={addMode}
            onClick={() => setAddMode((v) => !v)}
          >
            <PlusIcon size={14} />
            Add point
          </button>

          <button
            type="button"
            className="quiet-action icon-action"
            disabled={history.past.length === 0}
            aria-label="Undo"
            title="Undo (Ctrl+Z)"
            onClick={() => dispatch({ type: 'undo' })}
          >
            <UndoIcon size={14} />
            Undo
          </button>

          <button
            type="button"
            className="quiet-action icon-action"
            disabled={history.future.length === 0}
            aria-label="Redo"
            title="Redo (Ctrl+Shift+Z)"
            onClick={() => dispatch({ type: 'redo' })}
          >
            <RedoIcon size={14} />
            Redo
          </button>
        </div>

        <Resolution
          inline
          result={compilation.active?.result}
          ceiling={study.ceiling}
          change={(ceiling) =>
            editStudy((current) => ({ ...current, ceiling }))
          }
        />

        <div className="toolbar-buttons">
          <button
            type="button"
            className="quiet-action icon-action"
            aria-pressed={committeeOpen}
            onClick={() => {
              const nextOpen = !committeeOpen
              if (nextOpen) {
                setCommitteeView('compare')
                markGuideDone('committee')
              }
              setCommitteeOpen(nextOpen)
              setActiveRecordedId(undefined)
            }}
          >
            <CommitteeIcon size={14} />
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
      </div>

      {(bootingLive ||
        (basis.market === 'sepolia' && basis.liveQuote) ||
        snapshotExpired ||
        recovery ||
        storageMessage ||
        importMessage) && (
        <div className="status-strip">
          {bootingLive && (
            <p className="quoter-banner">
              <strong>Uniswap v4</strong>{' '}
              <span>
                Reading Ethereum Sepolia pool state and on-chain Quoter…
              </span>
            </p>
          )}
          {!bootingLive && basis.market === 'sepolia' && basis.liveQuote && (
            <p className="quoter-banner">
              <strong>Uniswap v4 Quoter</strong>{' '}
              <span className="mono">
                {measure.format(
                  Number(
                    formatUnits(
                      BigInt(basis.liveQuote.inputRaw),
                      basis.liveQuote.inputDecimals,
                    ),
                  ),
                )}{' '}
                {basis.liveQuote.inputSymbol} {'→ '}
                {measure.format(
                  Number(
                    formatUnits(
                      BigInt(basis.liveQuote.outputRaw),
                      basis.liveQuote.outputDecimals,
                    ),
                  ),
                )}{' '}
                {basis.liveQuote.outputSymbol}
              </span>{' '}
              <span className="meta-muted">
                Fee {basis.feePpm ? basis.feePpm / 10000 : 0.3}%
              </span>
            </p>
          )}
          {snapshotExpired && (
            <div className="stale-banner" role="status">
              <span>Pool snapshot older than 5 min.</span>
              <button
                type="button"
                className="quiet-action icon-action"
                onClick={() => void switchContext(choiceFor(basis), false)}
              >
                <RefreshIcon size={13} />
                Refresh pool data
              </button>
            </div>
          )}
          {recovery && (
            <div className="stale-banner" role="status">
              <span>Saved local study available.</span>
              <div className="toolbar-buttons">
                <button
                  type="button"
                  className="quiet-action primary-action"
                  onClick={() => {
                    dispatch({ type: 'restore', history: recovery.history })
                    setSelected(recovery.selected)
                    setRecovery(undefined)
                  }}
                >
                  Restore study
                </button>
                <button
                  type="button"
                  className="quiet-action"
                  onClick={() => setRecovery(undefined)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}
          {(storageMessage || (!presetOpen && importMessage)) && (
            <p className="field-error" role="status">
              {(!presetOpen && importMessage) || storageMessage}
            </p>
          )}
        </div>
      )}

      {committeeOpen && (
        <fieldset className="committee-tabs toolbar-buttons">
          <legend className="sr-only">Committee view</legend>
          {(['compare', 'design'] as const).map((view) => (
            <label key={view} className="quiet-action">
              <input
                type="radio"
                name="committee-view"
                value={view}
                checked={committeeView === view}
                onChange={() => setCommitteeView(view)}
              />
              <span>{view === 'compare' ? 'Compare' : 'Design'}</span>
            </label>
          ))}
        </fieldset>
      )}

      <main className="workspace">
        {!guideState.dismissed && !activeRecorded && !committeeOpen && (
          <OnboardingStrip
            basis={basis}
            activeTemplate={design.name}
            activeStep={activeGuideStep}
            completed={guideState.completed}
            canReturnFromWall={Boolean(previousBeforeWall)}
            onSelectStep={handleSelectGuideStep}
            onSelectPreset={(name) => applyPreset(name)}
            onScrubPercent={(pct) => {
              const raw = basis.spot * (1 + pct / 100)
              const clamped = Math.min(
                basis.domain[1],
                Math.max(basis.domain[0], Number(raw.toPrecision(6))),
              )
              setCursor(clamped)
              markGuideDone('scrub')
            }}
            onResetPrice={() => setCursor(basis.spot)}
            onTryWall={() => {
              if (basis.market !== 'concavity') {
                setPreviousBeforeWall(choiceFor(basis))
              }
              markGuideDone('wall')
              void switchContext({ market: 'concavity', invert: false })
            }}
            onReturnFromWall={() => {
              if (!previousBeforeWall) return
              const target = previousBeforeWall
              setPreviousBeforeWall(null)
              void switchContext(target)
            }}
            onOpenCommittee={() => {
              markGuideDone('committee')
              setCommitteeView('compare')
              setCommitteeOpen(true)
              setActiveRecordedId(undefined)
            }}
            onDismiss={() => {
              setGuideState((current) => ({ ...current, dismissed: true }))
              setActiveGuideStep(null)
            }}
          />
        )}
        <div
          className={`studio-grid${committeeOpen ? ' committee-mode' : ''}`}
          data-mobile-view={committeeView}
        >
          <section
            ref={canvasRef}
            tabIndex={-1}
            className="min-w-0 studio-canvas"
          >
            <Plots
              basis={visibleBasis}
              study={visibleStudy}
              plan={canvasPlan}
              overlays={committeeOverlays}
              stale={visibleStale || (!activeRecorded && stale)}
              readOnly={Boolean(activeRecorded)}
              wall={activeRecorded ? undefined : wall}
              problem={activeRecorded ? undefined : activeFailure}
              selected={selected}
              cursor={cursor}
              addMode={addMode && !committeeOpen}
              guideHighlight={guideHighlight}
              highlightedRange={highlightedRange}
              onHighlightRange={setHighlightedRange}
              onDrag={(id, target) => {
                editStudy(
                  (current) => ({
                    ...current,
                    checkpoints: current.checkpoints.map((p) =>
                      p.id === id ? { ...p, target } : p,
                    ),
                  }),
                  id + '-drag',
                )
              }}
              onDragState={(nextDragging) => {
                setDragging(nextDragging)
                if (!nextDragging) endEdit()
              }}
              onSelect={(id) => {
                setSelected(id)
              }}
              onScrub={(price) => {
                setCursor(price)
                if (
                  Math.abs(price - visibleBasis.spot) >
                  Math.max(1e-9, visibleBasis.spot * 0.002)
                ) {
                  markGuideDone('scrub')
                }
              }}
              onAddAt={(price, target) => addCheckpoint(price, target)}
              onUseWallLimit={useWallLimit}
              onEditWallPins={() => {
                const pinned = study.checkpoints.find((p) => p.pinned)
                if (pinned) setSelected(pinned.id)
              }}
              onApplyRecovery={applyRecovery}
            />

            {canvasPlan ? (
              <>
                <Inventory
                  basis={visibleBasis}
                  plan={canvasPlan}
                  cursor={cursor}
                />
                {!activeRecorded &&
                  !appliedPlan &&
                  compilation.active?.result && (
                    <PlanDetails
                      basis={visibleBasis}
                      plan={canvasPlan}
                      previous={previousPlan}
                      result={compilation.active.result}
                    />
                  )}
              </>
            ) : (
              <p className="inventory empty-inventory">
                Compile a valid plan to inspect inventory and token commitments.
              </p>
            )}
          </section>

          {committeeOpen ? (
            <aside
              className="inspector committee-inspector"
              aria-label="Liquidity Committee"
            >
              <div className="inspector-heading">
                <div>
                  <div className="heading-with-help">
                    <h2>Liquidity Committee</h2>
                    <HelpTip
                      topic="Liquidity Committee"
                      body="CFO prioritizes reserves and curve fit; Market Maker prioritizes trading depth. Both call the same deterministic compiler. Nothing executes without your approval."
                    />
                  </div>
                  <p>Independent CFO and Market Maker proposals</p>
                  {!visibleRun && (
                    <p className="field-note">
                      Inspect a recorded debate right away, or describe a
                      mandate below.
                    </p>
                  )}
                </div>
              </div>

              {recordedSessions.length > 0 && (
                <section
                  className="form-section recorded-switcher"
                  aria-label="Committee replays"
                >
                  <h3>Replays</h3>
                  <div className="recorded-chips">
                    {recordedSessions.map((session) => (
                      <button
                        key={session.id}
                        type="button"
                        className="quiet-action"
                        aria-pressed={activeRecordedId === session.id}
                        onClick={() => {
                          setActiveRecordedId(session.id)
                          const def =
                            session.run.decision &&
                            'planId' in session.run.decision
                              ? session.run.decision.planId
                              : session.run.plans[0]?.planId
                          setRecordedPlanId(def)
                          setRecordedCompareId(undefined)
                          setCursor(session.basis.spot)
                        }}
                      >
                        {session.title}
                      </button>
                    ))}
                  </div>
                  {activeRecorded && (
                    <div className="recorded-banner">
                      <span className="version-tag">
                        {activeRecorded.badge}
                      </span>
                      <p role="status">{activeRecorded.summary}</p>
                      <div className="toolbar-buttons">
                        {activeRecorded.evidencePath && (
                          <a
                            className="quiet-action"
                            href={activeRecorded.evidencePath}
                          >
                            Verified Hedera execution
                          </a>
                        )}
                        <button
                          type="button"
                          className="quiet-action"
                          onClick={() => {
                            setActiveRecordedId(undefined)
                            setCursor(basis.spot)
                          }}
                        >
                          Return to active study
                        </button>
                      </div>
                    </div>
                  )}
                </section>
              )}

              {!activeRecorded && (
                <section className="form-section committee-brief">
                  <form
                    onSubmit={(event) => {
                      event.preventDefault()
                      if (!description.trim()) return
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
                        name="mandateDescription"
                        rows={3}
                        placeholder="Describe reserve minimum, target shape, max positions, or priority..."
                        value={description}
                        onChange={(event) =>
                          setDescription(event.currentTarget.value)
                        }
                      />
                    </label>
                    <div className="prompt-chips">
                      {SAMPLE_PROMPTS.map((sample) => (
                        <button
                          key={sample.label}
                          type="button"
                          className="prompt-chip"
                          onClick={() => setDescription(sample.text)}
                        >
                          {sample.label}
                        </button>
                      ))}
                    </div>
                    <div className="toolbar-buttons">
                      <button
                        type="submit"
                        className="quiet-action"
                        disabled={
                          !description.trim() || Boolean(committee.task)
                        }
                      >
                        {committee.task === 'parse'
                          ? 'Interpreting...'
                          : 'Interpret'}
                      </button>
                    </div>
                  </form>

                  {committee.draft &&
                    committee.draft.snapshotId === basis.id &&
                    committee.draft.revision === history.revision && (
                      <MandateDraft
                        draft={committee.draft.value}
                        basis={basis}
                        apply={() => applyInferredDraft(false)}
                        dismiss={() => committee.setDraft(undefined)}
                      />
                    )}

                  <MandatePreferences
                    preferences={design.preferences}
                    quote={basis.quote.symbol}
                    change={(preferences) => {
                      userTouchedRef.current = true
                      dispatch({
                        type: 'edit',
                        change: (current) => ({ ...current, preferences }),
                      })
                    }}
                  />

                  {committee.availability?.accessCode && (
                    <label className="field">
                      <span>Committee access code</span>
                      <input
                        type="password"
                        value={committee.code}
                        onChange={(event) =>
                          committee.setCode(event.currentTarget.value)
                        }
                      />
                    </label>
                  )}

                  <div className="toolbar-buttons">
                    <button
                      type="button"
                      className="quiet-action primary-action"
                      disabled={!canConvene}
                      onClick={() => conveneCommittee()}
                    >
                      {committee.task === 'convene'
                        ? 'Convening...'
                        : 'Confirm and convene'}
                    </button>

                    {agent.enabled && basis.market === 'hedera' && (
                      <button
                        type="button"
                        className="quiet-action"
                        disabled={!canConvene}
                        onClick={() => setAgentMode('authorize')}
                      >
                        Authorize agent execution
                      </button>
                    )}
                  </div>

                  {committee.message && (
                    <p className="field-error" role="status">
                      {committee.message}
                    </p>
                  )}
                  {committee.pollingPaused && (
                    <div className="toolbar-buttons" role="status">
                      <span>{committee.pollingPaused}</span>
                      <button
                        type="button"
                        className="quiet-action"
                        onClick={committee.retryPolling}
                      >
                        Resume polling
                      </button>
                    </div>
                  )}
                  {clarifyHint && (
                    <p className="field-note" role="status">
                      {clarifyHint}
                    </p>
                  )}
                </section>
              )}

              {visibleRun && (
                <CommitteeResults
                  run={visibleRun}
                  stale={visibleStale}
                  active={activeCommitteePlanId}
                  comparison={activeCommitteeCompareId}
                  select={(id) =>
                    activeRecorded ? setRecordedPlanId(id) : setSelectedPlan(id)
                  }
                  compare={(id) =>
                    activeRecorded
                      ? setRecordedCompareId(id)
                      : setComparedPlan(id)
                  }
                  clarify={(field) => {
                    setClarifyHint(
                      `Update ${field} in Design mode before reconvening.`,
                    )
                  }}
                  recorded={Boolean(activeRecorded)}
                  onApplyPlan={(plan) => {
                    if (activeRecorded) {
                      setRecordedPlanId(plan.planId)
                      setRecordedCompareId(undefined)
                      setCommitteeView('design')
                      requestAnimationFrame(() => canvasRef.current?.focus())
                      return
                    }
                    if (!committeeMatchesCurrent || snapshotExpired) return
                    setApplied({
                      plan,
                      revision: history.revision,
                      snapshotId: basis.id,
                    })
                    setCommitteeOpen(false)
                  }}
                />
              )}
            </aside>
          ) : (
            <aside className="inspector" aria-labelledby="mandate-heading">
              <div className="inspector-heading">
                <div>
                  <h2 id="mandate-heading">Mandate</h2>
                  <p>
                    {basis.balances === 'account'
                      ? 'Account balances'
                      : basis.market === 'sepolia' || basis.market === 'hedera'
                        ? 'Sample balances · live pool'
                        : basis.reference}
                  </p>
                </div>
                <dl className="balances">
                  <div>
                    <dt>{basis.base.symbol}</dt>
                    <dd>{measure.format(tokenAmount(basis.base))}</dd>
                  </div>
                  <div>
                    <dt>{basis.quote.symbol}</dt>
                    <dd>{measure.format(tokenAmount(basis.quote))}</dd>
                  </div>
                </dl>
              </div>

              <ReserveControl
                basis={basis}
                value={study.reserve}
                onChange={(reserve) =>
                  editStudy((current) => ({ ...current, reserve }), 'reserve')
                }
                onEndEdit={endEdit}
              />

              <Checkpoints
                basis={basis}
                points={study.checkpoints}
                plan={displayedPlan}
                selected={selected}
                select={setSelected}
                edit={(id, change, key) =>
                  editStudy(
                    (current) => ({
                      ...current,
                      checkpoints: current.checkpoints.map((p) =>
                        p.id === id ? { ...p, ...change } : p,
                      ),
                    }),
                    key,
                  )
                }
                add={() => addCheckpoint()}
                remove={removeCheckpoint}
                endEdit={endEdit}
              />

              <Capacity
                basis={basis}
                depth={study.depth}
                change={(depth) =>
                  editStudy((current) => ({ ...current, depth }))
                }
                endEdit={endEdit}
              />
            </aside>
          )}
        </div>
      </main>

      <footer className="decision-bar" aria-label="Compilation and execution">
        <div className="decision-metrics">
          <div>
            <span>Free {visibleBasis.quote.symbol}</span>
            <strong>
              {footerPlan ? measure.format(footerPlan.freeQuote) : '—'}
            </strong>
          </div>
          <div>
            <span>Max error</span>
            <strong>
              {footerPlan
                ? `${measure.format(footerPlan.maxError)} ${visibleBasis.quote.symbol}`
                : '—'}
            </strong>
          </div>
          <div>
            <span>{tradeMetric ? 'Terminal move' : 'Spot depth'}</span>
            <strong>
              {footerPlan
                ? tradeMetric
                  ? tradeMetric.holdMove !== null &&
                    tradeMetric.holdMove !== undefined
                    ? `${measure.format(tradeMetric.holdMove)}% → ${measure.format(tradeMetric.move)}%`
                    : `${measure.format(tradeMetric.move)}%`
                  : measure.format(marketMetric(footerPlan, visibleBasis.spot))
                : '—'}
            </strong>
          </div>
        </div>

        {!activeRecorded && appliedPlan && (
          <span>
            Committee plan <code>{appliedPlan.planId.slice(0, 6)}</code>
          </span>
        )}
        {activeRecorded ? (
          <span className="compile-meta">Replay</span>
        ) : (
          <CompileStatus
            active={activeFailure}
            plan={activePlan}
            ceiling={study.ceiling}
            validation={compilation.validation}
            retry={() => dispatch({ type: 'retry' })}
            pause={dragging}
          />
        )}

        <div className="decision-cta" hidden={Boolean(activeRecorded)}>
          <WalletExecution
            account={walletAccount}
            chain={walletChain}
            design={executableDesign}
          />
          {!executableDesign && basis.market === 'sepolia' && (
            <button
              type="button"
              className="quiet-action"
              onClick={() => {
                void wallet.connect().then((connected) => {
                  if (connected) {
                    setAddress(connected)
                    void switchContext({
                      market: 'sepolia',
                      invert,
                      address: connected,
                    })
                  }
                })
              }}
            >
              {walletWrongNetwork
                ? 'Switch to Sepolia'
                : walletAccount
                  ? 'Load account balances'
                  : 'Connect Sepolia'}
            </button>
          )}
          {basis.market === 'hedera' && !committeeOpen && (
            <button
              type="button"
              className="quiet-action primary-action"
              onClick={() => {
                markGuideDone('committee')
                setCommitteeOpen(true)
              }}
            >
              Convene for Hedera
            </button>
          )}
          {activePlan &&
            !executableDesign &&
            !activePlan.positions.length &&
            inventoryAt(activePlan, basis.spot).value >= 0 && (
              <span className="hold-note">0 added ranges</span>
            )}
        </div>
      </footer>

      <dialog
        ref={presetDialog}
        className="preset-dialog"
        aria-labelledby="start-design-title"
        onClose={() => {
          setPresetOpen(false)
          setModalMandateOpen(false)
        }}
      >
        <div className="inline-controls">
          <div>
            <h2 id="start-design-title">Start design</h2>
            <p>
              Start from a payoff shape, describe a mandate, or import a
              blueprint.
            </p>
          </div>
          <button
            type="button"
            className="quiet-action"
            onClick={() => setPresetOpen(false)}
          >
            Close
          </button>
        </div>

        <div className="preset-list">
          {templateCards.map(({ entry, svg }) => (
            <article key={entry.name} className="preset-card">
              <svg
                className="template-preview"
                viewBox="0 0 108 46"
                aria-hidden="true"
              >
                <path className="plot-axis" d="M 5 4 V 43 H 104" />
                <polyline className="hold-line" points={svg.hold} />
                <polyline className="compiled-line" points={svg.curve} />
                <circle
                  className="anchor-point"
                  cx={svg.spotX}
                  cy={svg.spotY}
                  r="2.4"
                />
              </svg>
              <h3>{entry.name}</h3>
              <p>{entry.description}</p>
              <button
                type="button"
                className="quiet-action primary-action"
                aria-label={`Use ${entry.name} template`}
                onClick={() => applyPreset(entry.name)}
              >
                Use template
              </button>
            </article>
          ))}
        </div>

        <div className="start-secondary">
          {importMessage && (
            <p className="field-error" role="status">
              {importMessage}
            </p>
          )}
          <div className="toolbar-buttons">
            <button
              type="button"
              className="quiet-action"
              onClick={() => setModalMandateOpen((v) => !v)}
            >
              Describe mandate
            </button>
            <button type="button" className="quiet-action" onClick={startBlank}>
              Start blank
            </button>
            <button
              type="button"
              className="quiet-action"
              onClick={() => {
                setPresetOpen(false)
                void switchContext({ market: 'concavity', invert: false })
              }}
            >
              Try The Wall
            </button>
            <label className="quiet-action file-button">
              <span>Blueprint file</span>
              <input
                ref={importInput}
                type="file"
                accept=".contour,application/json"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0]
                  if (!file) return
                  void readBlueprintFile(file)
                    .then((loaded) => {
                      setPresetOpen(false)
                      setImportMessage('')
                      setBlueprintView({ kind: 'import', design: loaded })
                    })
                    .catch((err) => {
                      setImportMessage(
                        err instanceof Error
                          ? err.message
                          : 'Invalid blueprint file.',
                      )
                    })
                  event.currentTarget.value = ''
                }}
              />
            </label>
          </div>

          {modalMandateOpen && (
            <form
              className="modal-mandate"
              onSubmit={(event) => {
                event.preventDefault()
                if (!description.trim()) return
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
                  name="modalMandateDescription"
                  rows={3}
                  value={description}
                  onChange={(event) =>
                    setDescription(event.currentTarget.value)
                  }
                />
              </label>
              <div className="prompt-chips">
                {SAMPLE_PROMPTS.map((sample) => (
                  <button
                    key={sample.label}
                    type="button"
                    className="prompt-chip"
                    onClick={() => setDescription(sample.text)}
                  >
                    {sample.label}
                  </button>
                ))}
              </div>
              <div className="toolbar-buttons">
                <button
                  type="submit"
                  className="quiet-action primary-action"
                  disabled={!description.trim() || Boolean(committee.task)}
                >
                  Interpret
                </button>
              </div>
              {committee.draft &&
                committee.draft.snapshotId === basis.id &&
                committee.draft.revision === history.revision && (
                  <MandateDraft
                    draft={committee.draft.value}
                    basis={basis}
                    apply={() => applyInferredDraft(true)}
                    dismiss={() => committee.setDraft(undefined)}
                  />
                )}
            </form>
          )}
        </div>
      </dialog>

      {blueprintView && (
        <BlueprintSheet
          view={blueprintView}
          basis={basis}
          design={design}
          plan={displayedPlan}
          selection={selected}
          onClose={() => {
            setBlueprintView(undefined)
            clearBlueprintLink()
          }}
          onOpen={(loaded, nextSnapshot) => {
            userTouchedRef.current = true
            const bound = bindBlueprint(loaded, nextSnapshot)
            setBasis(nextSnapshot)
            setMarket(nextSnapshot.market)
            setContextMarket(nextSnapshot.market)
            const choice = choiceFor(nextSnapshot)
            setInvert(choice.invert)
            setContextInvert(choice.invert)
            setAddress(choice.address ?? '')
            setCursor(nextSnapshot.spot)
            dispatch({
              type: 'reset',
              design: {
                name: loaded.name,
                study: bound.study,
                preferences: bound.preferences,
                units: loaded.units,
                source: loaded,
              },
            })
            setSelected(initialSelected(nextSnapshot, bound.study))
            setBlueprintView(undefined)
            clearBlueprintLink()
          }}
        />
      )}

      <AgentSheet
        agent={agent}
        mode={agentMode}
        basis={basis}
        plan={activePlan}
        reserve={study.reserve}
        canAuthorize={
          committeeOpen && basis.market === 'hedera' && agent.enabled
        }
        authorize={(envelope, _code) => {
          conveneCommittee({ envelope, code: _code })
        }}
        close={() => setAgentMode(undefined)}
      />
    </div>
  )
}
