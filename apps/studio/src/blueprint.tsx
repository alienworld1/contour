import { useEffect, useRef, useState } from 'react'
import {
  bindBlueprint,
  createBlueprint,
  maxBlueprintBytes,
  maxShareCharacters,
  parseBlueprint,
  relativeUnits,
} from '../../../packages/contracts/blueprint.ts'
import type {
  Blueprint,
  BlueprintUnits,
} from '../../../packages/contracts/blueprint.ts'
import type { Snapshot } from '../../../packages/contracts/compile.ts'
import { snapshotMaxAgeMs } from '../../../packages/contracts/compile.ts'
import { objectiveLabels } from '../../../packages/contracts/committee.ts'
import { choiceFor, readBasis } from './study-storage.ts'
import type { ContextChoice } from './study-storage.ts'
import { measure } from './study.ts'
import type { Design } from './study.ts'

const prefix = '#blueprint='
export function linkedBlueprint() {
  const hash = window.location.hash
  if (!hash.startsWith(prefix)) return
  const payload = hash.slice(prefix.length)
  if (payload.length > maxShareCharacters)
    throw Error('Blueprint link exceeds the 8 KiB limit. Ask for the file.')
  if (!/^[A-Za-z0-9_-]+$/.test(payload))
    throw Error('Blueprint link is malformed.')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(
        atob(payload.replaceAll('-', '+').replaceAll('_', '/')),
        (character) => character.charCodeAt(0),
      ),
    )
  } catch {
    throw Error('Blueprint link is malformed.')
  }
  return parseBlueprint(text)
}

function shareLink(design: Blueprint) {
  const text = JSON.stringify(design)
  const bytes = new TextEncoder().encode(text)
  // The schema and file limit keep this input below the argument limit.
  const encoded = btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
  if (encoded.length > maxShareCharacters) return
  const url = new URL(window.location.pathname, window.location.origin)
  url.hash = prefix + encoded
  return url.href
}

export function clearBlueprintLink() {
  const { hash, pathname, search } = window.location
  if (hash.startsWith(prefix))
    history.replaceState(history.state, '', pathname + search)
}

export async function readBlueprintFile(file: File) {
  if (file.size > maxBlueprintBytes)
    throw Error('Blueprint exceeds the 16 KiB file limit.')
  return parseBlueprint(await file.text())
}

type ImportStage = { design: Blueprint; next?: Snapshot }
export type BlueprintView =
  { kind: 'share' } | ({ kind: 'import' } & ImportStage)

const contexts: Record<Snapshot['market'], string> = {
  example: 'Example',
  concavity: 'Concavity example',
  sepolia: 'Sepolia · Uniswap v4',
  hedera: 'Hedera Testnet · SaucerSwap V2',
}
const labels: Record<keyof BlueprintUnits, string> = {
  checkpoints: 'Payoff coordinates',
  reserve: 'Reserve units',
  trade: 'Trade input units',
}

function BlueprintPreview({ design }: { design: Blueprint }) {
  const points = design.study.checkpoints.toSorted((a, b) => a.price - b.price)
  const prices = points.map(({ price }) => price)
  const values = points.map(({ target }) => Number(target))
  const low = Math.min(...prices)
  const high = Math.max(...prices)
  const peak = Math.max(1e-18, ...values)
  const coords = points.map((point, index) => ({
    ...point,
    x: high > low ? 155 + 860 * ((point.price - low) / (high - low)) : 585,
    y: 417 - (270 * values[index]) / peak,
  }))
  return (
    <figure className="blueprint-preview">
      <svg
        viewBox="0 0 1200 630"
        role="img"
        aria-label="Blueprint drawing of requested checkpoints"
      >
        <path
          className="blueprint-grid"
          d="M100 155H1100 M100 245H1100 M100 335H1100 M100 425H1100 M100 515H1100 M100 155V515 M350 155V515 M600 155V515 M850 155V515 M1100 155V515"
        />
        <path
          className="blueprint-grid"
          d="M85 142h30m-15-15v30 M1085 530h30m-15-15v30 M100 110H1100 M850 515V581 M100 581H1100"
        />
        <text x="100" y="84" className="blueprint-title">
          {design.name}
        </text>
        <text x="1100" y="84" textAnchor="end">
          REQUESTED PAYOFF
        </text>
        {coords.length > 1 && (
          <polyline points={coords.map(({ x, y }) => `${x},${y}`).join(' ')} />
        )}
        {coords.map(({ id, x, y, pinned }) =>
          pinned ? (
            <rect key={id} x={x - 9} y={y - 9} width="18" height="18" />
          ) : (
            <circle key={id} cx={x} cy={y} r="9" />
          ),
        )}
        {!coords.length && (
          <text x="600" y="338" textAnchor="middle">
            No checkpoints
          </text>
        )}
        <text x="100" y="562">
          {design.study.ceiling} MAX POSITIONS
        </text>
        <text x="1100" y="562" textAnchor="end">
          CONTOUR / V{design.version}
        </text>
      </svg>
    </figure>
  )
}

function ShareBlueprint({
  design,
  basis,
  selection,
}: {
  design: Design
  basis: Snapshot
  selection?: string
}) {
  const [units, setUnits] = useState(design.units ?? relativeUnits)
  const [message, setMessage] = useState('')
  let exported: Blueprint | undefined
  try {
    exported =
      design.source &&
      JSON.stringify(units) === JSON.stringify(design.source.units)
        ? design.source
        : createBlueprint(
            design.name,
            design.study,
            design.preferences,
            basis,
            units,
            selection,
          )
    exported = { ...exported, selected: selection }
  } catch {
    // Invalid local drafts can be edited before export.
  }
  const link = exported && shareLink(exported)

  async function copy() {
    if (!link) return
    try {
      await navigator.clipboard.writeText(link)
      setMessage('Blueprint link copied.')
    } catch {
      setMessage('Select and copy the link below.')
    }
  }

  function download() {
    if (!exported) return
    const data = new Blob([JSON.stringify(exported, null, 2) + '\n'], {
      type: 'application/json',
    })
    const url = URL.createObjectURL(data)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download =
      exported.name.toLowerCase().replaceAll(' ', '-') + '.contour'
    anchor.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <>
      {exported && <BlueprintPreview design={exported} />}
      <div className="blueprint-units">
        {(['checkpoints', 'reserve', 'trade'] as const).map((field) => (
          <label key={field} className="field">
            <span>{labels[field]}</span>
            <select
              value={units[field]}
              onChange={(event) => {
                const value = event.currentTarget.value
                if (value === 'relative' || value === 'absolute') {
                  setUnits({ ...units, [field]: value })
                  setMessage('')
                }
              }}
            >
              <option value="relative">
                {field === 'checkpoints'
                  ? 'Normalized'
                  : 'Percentage of balance'}
              </option>
              <option value="absolute">Absolute</option>
            </select>
          </label>
        ))}
      </div>
      {exported ? (
        <p>
          Links and files disclose the checkpoints, reserve, trade requirements,
          priorities and position limit shown in this blueprint.
        </p>
      ) : (
        <p role="status">
          This study could not be exported with these units. Check the study
          fields or choose absolute units.
        </p>
      )}
      {exported && <IntentSummary design={exported} />}
      <div className="inline-controls">
        <button
          className="quiet-action primary-action"
          type="button"
          disabled={!link}
          onClick={() => void copy()}
        >
          Copy link
        </button>
        <button
          className="quiet-action"
          type="button"
          disabled={!exported}
          onClick={download}
        >
          Export .contour
        </button>
      </div>
      {exported && !link && <p>Use the file export for this blueprint.</p>}
      {message && <p role="status">{message}</p>}
      {message === 'Select and copy the link below.' && (
        <label className="field">
          <span>Blueprint link</span>
          <input
            value={link}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
      )}
      <details>
        <summary>Use with MCP</summary>
        <p>
          Run <code>pnpm --silent mcp</code> from Contour. Pass the exported
          blueprint and a registered pool or supplied evaluation snapshot to{' '}
          <code>compile_contour</code>. The tool returns an evaluation-only
          compiler result.
        </p>
      </details>
    </>
  )
}

function IntentSummary({
  design,
  bound,
  basis,
}: {
  design: Blueprint
  bound?: ReturnType<typeof bindBlueprint>
  basis?: Snapshot
}) {
  const { checkpoints, reserve, depth, ceiling } = bound?.study ?? design.study
  const percent = (amount: string) => measure.format(Number(amount) * 100) + '%'
  const amount = (
    value: string,
    mode: BlueprintUnits['reserve'],
    symbol: string,
  ) => (!bound && mode === 'relative' ? percent(value) : value + ' ' + symbol)
  const quote = basis?.quote.symbol ?? design.tokenUnits?.quote ?? 'quote'
  const base = basis?.base.symbol ?? design.tokenUnits?.base ?? 'base'
  const latitude = (bound?.preferences ?? design.preferences).payoffLatitude
  return (
    <>
      <dl className="blueprint-facts">
        <div>
          <dt>Reserve</dt>
          <dd>{amount(reserve, design.units.reserve, quote)}</dd>
        </div>
        {Number(latitude) > 0 && (
          <div>
            <dt>Payoff latitude</dt>
            <dd>{amount(latitude, design.units.checkpoints, quote)}</dd>
          </div>
        )}
        <div>
          <dt>Capacity</dt>
          <dd>
            {depth.kind === 'none'
              ? 'None'
              : depth.kind === 'band'
                ? `${depth.minimum} liquidity · ${measure.format(depth.lower)}–${measure.format(depth.upper)}`
                : [
                    depth.direction !== 'quote'
                      ? amount(depth.baseInput, design.units.trade, base)
                      : null,
                    depth.direction !== 'base'
                      ? amount(depth.quoteInput, design.units.trade, quote)
                      : null,
                    `${depth.maxMove}% max move`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
          </dd>
        </div>
        <div>
          <dt>Priority</dt>
          <dd>
            {design.preferences.priority
              ? objectiveLabels[design.preferences.priority]
              : 'Unset'}
          </dd>
        </div>
        <div>
          <dt>Max positions</dt>
          <dd>{ceiling}</dd>
        </div>
      </dl>
      {checkpoints.length > 0 && (
        <details open={bound ? true : undefined}>
          <summary>Checkpoints</summary>
          <ul className="blueprint-points">
            {checkpoints.map(({ id, price, target, tolerance, pinned }) => (
              <li key={id}>
                {measure.format(price)} · {measure.format(Number(target))}
                {pinned
                  ? ` · pinned ±${measure.format(Number(tolerance))}`
                  : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  )
}

function ImportBlueprint({
  initial,
  basis,
  onOpen,
}: {
  initial: ImportStage
  basis: Snapshot
  onOpen: (design: Blueprint, next: Snapshot) => void
}) {
  const { design } = initial
  const [next, setNext] = useState(initial.next)
  const [choice, setChoice] = useState<ContextChoice>(
    choiceFor(initial.next ?? basis),
  )
  const [reading, setReading] = useState(false)
  const [message, setMessage] = useState('')
  const request = useRef<AbortController>(null)
  useEffect(() => () => request.current?.abort(), [])
  let bound: ReturnType<typeof bindBlueprint> | undefined
  if (next) {
    try {
      bound = bindBlueprint(design, next)
    } catch {
      // Changing the destination can resolve a missing relative anchor.
    }
  }
  const live = choice.market === 'sepolia' || choice.market === 'hedera'

  async function preview() {
    const controller = new AbortController()
    request.current = controller
    setReading(true)
    setMessage('')
    try {
      const destination = await readBasis(choice, controller.signal)
      if (!controller.signal.aborted) setNext(destination)
    } catch (error) {
      if (!controller.signal.aborted)
        setMessage(
          error instanceof Error &&
            choice.address &&
            !/^0x[0-9a-fA-F]{40}$/.test(choice.address)
            ? 'Enter a valid EVM address.'
            : 'Pool data unavailable. Retry.',
        )
    } finally {
      if (!controller.signal.aborted) setReading(false)
    }
  }

  return (
    <>
      <BlueprintPreview design={design} />
      {design.tokenUnits && (
        <p>
          Source units {design.tokenUnits.base} / {design.tokenUnits.quote}
        </p>
      )}
      <p>
        Payoff coordinates{' '}
        {design.units.checkpoints === 'relative'
          ? 'follow the destination price window and starting portfolio value'
          : 'keep their numeric values'}
        . Reserve{' '}
        {design.units.reserve === 'relative'
          ? 'scales with quote balance'
          : 'keeps its numeric amount'}
        .
        {design.study.depth.kind === 'trade' &&
          (design.units.trade === 'relative'
            ? ' Trade sizes scale with the corresponding token balances.'
            : ' Trade sizes keep their numeric amounts.')}
        {design.study.depth.kind === 'band' &&
          ' Minimum liquidity keeps its numeric amount.'}
      </p>
      {next ? (
        <>
          <p>
            <strong>{contexts[next.market]}</strong> · {next.base.symbol} /{' '}
            {next.quote.symbol} · {next.account ?? 'Example balances'}
          </p>
          {bound ? (
            <IntentSummary design={design} bound={bound} basis={next} />
          ) : (
            <p role="status">
              This destination cannot represent the translated amounts. Choose
              another pool or account.
            </p>
          )}
          <div className="inline-controls">
            <button
              className="quiet-action primary-action"
              type="button"
              disabled={!bound}
              onClick={() => {
                if (
                  next.observedAt &&
                  Date.now() - Date.parse(next.observedAt) >= snapshotMaxAgeMs
                ) {
                  setMessage(
                    'The destination snapshot expired. Preview the translation again.',
                  )
                  setNext(undefined)
                  return
                }
                onOpen(design, next)
              }}
            >
              Confirm and compile
            </button>
            <button
              className="quiet-action"
              type="button"
              onClick={() => setNext(undefined)}
            >
              Change destination
            </button>
          </div>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void preview()
          }}
        >
          <fieldset disabled={reading} className="blueprint-destination">
            <label className="field">
              <span>Destination pool</span>
              <select
                value={choice.market}
                onChange={(event) => {
                  const market = event.currentTarget.value
                  if (
                    market === 'example' ||
                    market === 'concavity' ||
                    market === 'sepolia' ||
                    market === 'hedera'
                  )
                    setChoice(
                      market === basis.market
                        ? choiceFor(basis)
                        : { market, invert: false },
                    )
                }}
              >
                {Object.entries(contexts).map(([value, title]) => (
                  <option key={value} value={value}>
                    {title}
                  </option>
                ))}
              </select>
            </label>
            {live && (
              <>
                <label className="field">
                  <span>Destination account (optional)</span>
                  <input
                    autoComplete="off"
                    value={choice.address ?? ''}
                    onChange={(event) =>
                      setChoice({
                        ...choice,
                        address: event.currentTarget.value.trim() || undefined,
                      })
                    }
                  />
                </label>
                <label className="pin-label">
                  <input
                    type="checkbox"
                    checked={choice.invert}
                    onChange={(event) =>
                      setChoice({
                        ...choice,
                        invert: event.currentTarget.checked,
                      })
                    }
                  />{' '}
                  Reverse destination base and quote
                </label>
              </>
            )}
            <button className="quiet-action primary-action" type="submit">
              {reading ? 'Reading pool data' : 'Preview translation'}
            </button>
          </fieldset>
        </form>
      )}
      {message && <p role="status">{message}</p>}
    </>
  )
}

export function BlueprintSheet({
  view,
  basis,
  design,
  selection,
  onClose,
  onOpen,
}: {
  view: BlueprintView
  basis: Snapshot
  design: Design
  selection?: string
  onClose: () => void
  onOpen: (design: Blueprint, next: Snapshot) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const sheet = dialog.current
    sheet?.showModal()
  }, [])
  return (
    <dialog
      ref={dialog}
      className="preset-dialog blueprint-dialog"
      aria-labelledby="blueprint-title"
      onClose={onClose}
    >
      <div className="inline-controls">
        <h2 id="blueprint-title">
          {view.kind === 'share' ? 'Share blueprint' : 'Import blueprint'}
        </h2>
        <form method="dialog">
          <button className="quiet-action" type="submit" autoFocus>
            Close
          </button>
        </form>
      </div>
      {view.kind === 'share' ? (
        <ShareBlueprint design={design} basis={basis} selection={selection} />
      ) : (
        <ImportBlueprint initial={view} basis={basis} onOpen={onOpen} />
      )}
    </dialog>
  )
}
