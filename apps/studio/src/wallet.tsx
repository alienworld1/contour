import { useCallback, useEffect, useRef, useState } from 'react'
import { scaleLinear } from 'd3-scale'
import { formatEther, formatUnits } from 'viem'
import { z } from 'zod'
import {
  txHash,
  walletReceipt,
  walletReview,
} from '../../../packages/contracts/wallet.ts'
import type {
  WalletAttempt,
  WalletRequest,
  WalletReview,
} from '../../../packages/contracts/wallet.ts'
import type {
  Plan,
  Snapshot,
  Study,
} from '../../../packages/contracts/compile.ts'
import { measure } from './study.ts'
import {
  isRejected,
  isUnsettled,
  readJournal,
  sendStep,
  sepoliaChain,
  useWalletJournal,
} from './wallet-state.ts'

type Address = WalletRequest['account']
type MintDesign = { basis: Snapshot; plan: Plan; study: Study; name: string }
type Target =
  { kind: 'mint'; design: MintDesign } | { kind: 'remove'; ids: string[] }
type Session = { target: Target; review?: WalletReview }
const statusLabel: Record<WalletAttempt['status'], string> = {
  awaiting: 'Awaiting wallet',
  submitted: 'Submitted',
  unknown: 'Confirmation unknown',
  rejected: 'Signature rejected',
  failed: 'Transaction reverted',
  replaced: 'Replaced in wallet',
  confirmed: 'Confirmed',
  reconciled: 'Reconciled',
}
const errorPayload = z.object({ message: z.string() })
const tokens = ['USDC', 'WETH']
const pair = (amounts: readonly string[]) =>
  amounts
    .map(
      (amount, i) =>
        `${formatUnits(BigInt(amount), i === 0 ? 6 : 18)} ${tokens[i]}`,
    )
    .join(' / ')
const maxFee = ({ next }: WalletReview) =>
  BigInt(next.gas) * BigInt(next.gasPrice)
const explorer = 'https://sepolia.etherscan.io/'

async function walletApi<T>(
  route: string,
  body: unknown,
  schema: z.ZodType<T>,
) {
  const response = await fetch('/api/wallet/' + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  })
  const payload: unknown = await response.json()
  if (!response.ok) {
    const failure = errorPayload.safeParse(payload)
    throw Error(
      failure.success
        ? failure.data.message
        : 'Sepolia is unavailable. Check again.',
    )
  }
  return schema.parse(payload)
}

function requestFor(target: Target, account: Address): WalletRequest {
  return target.kind === 'mint'
    ? {
        kind: 'mint',
        account,
        snapshotId: target.design.basis.id,
        planId: target.design.plan.planId,
      }
    : { kind: 'remove', account, ids: target.ids }
}

function requestReview(target: Target, account: Address) {
  return walletApi('review', requestFor(target, account), walletReview)
}

function describeChanges(old: WalletReview, fresh: WalletReview) {
  if (old.sqrt !== fresh.sqrt)
    return `Pool price changed from ${measure.format(old.spot)} to ${measure.format(fresh.spot)} USDC per WETH. Review again.`
  if (old.balances.some((balance, i) => balance !== fresh.balances[i]))
    return `Wallet balances changed from ${pair(old.balances)} to ${pair(fresh.balances)}. Review again.`
  if (old.quote?.output !== fresh.quote?.output && old.quote && fresh.quote)
    return `The pool quote changed from ${formatUnits(BigInt(old.quote.output), 6)} to ${formatUnits(BigInt(fresh.quote.output), 6)} USDC. Review again.`
  if (old.next.label !== fresh.next.label)
    return `The next step changed from “${old.next.label}” to “${fresh.next.label}”. Review again.`
  if (maxFee(fresh) > maxFee(old))
    return `The fee cap rose from ${formatEther(maxFee(old))} to ${formatEther(maxFee(fresh))} ETH. Review again.`
  return 'The wallet nonce or position amounts changed. Review again.'
}

export function WalletExecution({
  account,
  chain,
  design,
}: {
  account?: Address
  chain?: string
  design?: MintDesign
}) {
  const { attempts, available, save } = useWalletJournal()
  const [session, setSession] = useState<Session>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [inspectId, setInspectId] = useState<string>()
  const [manualHash, setManualHash] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const actionInFlight = useRef(false)
  const receiptInFlight = useRef(new Set<string>())
  const activeAccount = chain === sepoliaChain ? account : undefined
  const reviewed = session?.review
  const inspection = attempts.find(({ id }) => id === inspectId)
  const scopeAccount = session
    ? (reviewed?.account ?? activeAccount)
    : inspection?.account
  const related = attempts.filter((attempt) => attempt.account === scopeAccount)
  const waiting = related.find(isUnsettled)
  const samePlan =
    session?.target.kind === 'mint' &&
    session.target.design.plan.planId === design?.plan.planId &&
    session.target.design.basis.id === design?.basis.id
  const alreadyMinted = attempts.some(
    (attempt) =>
      attempt.account === activeAccount &&
      attempt.planId === design?.plan.planId &&
      attempt.review.next.kind === 'mint' &&
      attempt.status === 'reconciled',
  )
  const ready = Boolean(
    activeAccount &&
    design?.plan.positions.length &&
    !alreadyMinted &&
    available,
  )
  const walletBlocked =
    !activeAccount ||
    (reviewed && reviewed.account !== activeAccount) ||
    (session?.target.kind === 'mint' && !samePlan)

  const refresh = useCallback(
    async (attempt: WalletAttempt, replacement?: WalletAttempt['hash']) => {
      if (receiptInFlight.current.has(attempt.id)) return
      const hash = replacement ?? attempt.recoveryHash ?? attempt.hash
      if (!hash) return
      receiptInFlight.current.add(attempt.id)
      try {
        const { kind, to, data, nonce } = attempt.review.next
        const response = await walletApi(
          'reconcile',
          { account: attempt.account, hash, call: { kind, to, data, nonce } },
          walletReceipt,
        )
        const current = readJournal().find(({ id }) => id === attempt.id)
        if (
          !current ||
          !isUnsettled(current) ||
          current.hash !== attempt.hash ||
          current.recoveryHash !== attempt.recoveryHash
        )
          return
        if (response.status === 'pending') {
          if (
            replacement ||
            (current.status !== 'confirmed' &&
              Date.now() - current.startedAt > 90_000)
          ) {
            save({
              ...current,
              recoveryHash: replacement ?? current.recoveryHash,
              status: current.status === 'confirmed' ? 'confirmed' : 'unknown',
            })
          }
        } else if (response.status === 'reconciled') {
          save({
            ...current,
            hash,
            recoveryHash: undefined,
            status: 'reconciled',
            result: response.result,
          })
        } else {
          save({
            ...current,
            hash,
            recoveryHash: undefined,
            status: response.status,
          })
        }
      } catch (problem) {
        if (replacement)
          setError(
            problem instanceof Error
              ? problem.message
              : 'Check the transaction hash.',
          )
        else {
          const current = readJournal().find(({ id }) => id === attempt.id)
          if (current?.status === 'submitted' && current.hash === attempt.hash)
            save({ ...current, status: 'unknown' })
        }
      } finally {
        receiptInFlight.current.delete(attempt.id)
      }
    },
    [save],
  )

  // Only submitted steps poll automatically. An unknown or incomplete receipt has an explicit refresh.
  const pending = attempts.find((attempt) => attempt.status === 'submitted')
  useEffect(() => {
    if (!pending) return
    void refresh(pending)
    const timer = setInterval(() => void refresh(pending), 8000)
    return () => clearInterval(timer)
  }, [pending, refresh])

  async function openReview(target: Target) {
    if (!activeAccount || actionInFlight.current) return
    if (!dialog.current?.open) dialog.current?.showModal()
    actionInFlight.current = true
    setSession({ target })
    setInspectId(undefined)
    setError('')
    setBusy(true)
    try {
      if (
        readJournal().some(
          (attempt) =>
            attempt.account === activeAccount && isUnsettled(attempt),
        )
      )
        throw Error('Check the outstanding wallet step before continuing.')
      const review = await requestReview(target, activeAccount)
      if (review.account !== activeAccount)
        throw Error('The review account does not match the wallet.')
      setSession({ target, review })
    } catch (problem) {
      setError(
        problem instanceof Error
          ? problem.message
          : 'Review unavailable. Try again.',
      )
    } finally {
      setBusy(false)
      actionInFlight.current = false
    }
  }

  async function sign() {
    if (
      !reviewed ||
      !session ||
      walletBlocked ||
      !activeAccount ||
      actionInFlight.current
    )
      return
    const target = session.target
    actionInFlight.current = true
    setBusy(true)
    setError('')
    try {
      if (!navigator.locks)
        throw Error(
          'Wallet signing needs a secure browser context with Web Locks.',
        )
      await navigator.locks.request(
        'contour-sepolia:' + activeAccount,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) throw Error('Another Studio tab is using this wallet.')
          const current = readJournal().filter(
            (attempt) => attempt.account === activeAccount,
          )
          if (current.some(isUnsettled))
            throw Error('Check the outstanding wallet step first.')
          if (
            target.kind === 'mint' &&
            current.some(
              (entry) =>
                entry.planId === target.design.plan.planId &&
                entry.review.next.kind === 'mint' &&
                entry.status === 'reconciled',
            )
          )
            throw Error('This plan already minted positions.')
          const fresh = await requestReview(target, activeAccount)
          if (fresh.account !== activeAccount)
            throw Error('The review account does not match the wallet.')
          if (
            fresh.fingerprint !== reviewed.fingerprint ||
            maxFee(fresh) > maxFee(reviewed) ||
            Date.now() / 1000 >= reviewed.expiresAt
          ) {
            setSession({ target, review: fresh })
            throw Error(
              Date.now() / 1000 >= reviewed.expiresAt
                ? 'The review expired. Review the fresh values.'
                : describeChanges(reviewed, fresh),
            )
          }
          const attempt: WalletAttempt = {
            id: crypto.randomUUID(),
            account: activeAccount,
            review: fresh,
            startedAt: Date.now(),
            status: 'awaiting',
            ...(target.kind === 'mint'
              ? { planId: target.design.plan.planId, design: target.design }
              : { removalIds: target.ids }),
          }
          let prompting = false
          let hash: WalletAttempt['hash']
          try {
            hash = await sendStep(fresh, () => {
              save(attempt)
              prompting = true
              setSession({ target })
            })
          } catch (problem) {
            if (!prompting) throw problem
            const rejected = isRejected(problem)
            save({ ...attempt, status: rejected ? 'rejected' : 'unknown' })
            throw Error(
              rejected
                ? 'Signature rejected. Review again to retry.'
                : 'Wallet submission is uncertain. Check wallet activity for the transaction hash.',
              { cause: problem },
            )
          }
          save({ ...attempt, hash, status: 'submitted' })
          if (fresh.next.kind === 'mint' || fresh.next.kind === 'remove') {
            setSession(undefined)
            setInspectId(attempt.id)
          }
        },
      )
    } catch (problem) {
      if (
        problem instanceof Error &&
        /refresh pool data|plan expired/i.test(problem.message)
      )
        setSession({ target })
      setError(
        problem instanceof Error
          ? problem.message
          : 'Wallet action unavailable. Check again.',
      )
    } finally {
      setBusy(false)
      actionInFlight.current = false
    }
  }

  function inspect(attempt: WalletAttempt) {
    setError('')
    setManualHash('')
    setSession(undefined)
    setInspectId(attempt.id)
    if (!dialog.current?.open) dialog.current?.showModal()
  }

  const burned = new Set(
    attempts.flatMap((attempt) => attempt.result?.burned ?? []),
  )
  const selectedAttempts = session
    ? related.filter(
        (attempt) =>
          attempt.id === waiting?.id ||
          (session.target.kind === 'mint' &&
            attempt.planId === session.target.design.plan.planId),
      )
    : inspection
      ? [inspection]
      : []
  const latest = attempts[0]
  return (
    <>
      {(design || latest || (activeAccount && !available)) && (
        <div className="wallet-actions" aria-label="Wallet execution">
          {design && (
            <button
              type="button"
              className="quiet-action primary-action"
              disabled={!ready || busy}
              onClick={() => void openReview({ kind: 'mint', design })}
            >
              Review
            </button>
          )}
          {latest && (
            <details className="wallet-activity">
              <summary>Wallet activity ({attempts.length})</summary>
              <ul>
                {attempts.map((attempt) => (
                  <li key={attempt.id}>
                    <button
                      type="button"
                      className="quiet-action activity-btn"
                      onClick={() => inspect(attempt)}
                    >
                      <span>{attempt.review.next.label}</span>{' '}
                      <span className="status-pill">
                        {attempt.status === 'awaiting' && !busy
                          ? 'Confirmation unknown'
                          : statusLabel[attempt.status]}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {!available && (
            <p>Wallet storage is unavailable. Restore local storage to sign.</p>
          )}
        </div>
      )}
      <dialog
        ref={dialog}
        className="wallet-sheet"
        aria-labelledby="wallet-heading"
      >
        <header className="inline-controls">
          <h1 id="wallet-heading">
            {session?.target.kind === 'remove'
              ? 'Review removal'
              : session
                ? 'Review deployment'
                : 'Inspect transaction'}
          </h1>
          <form method="dialog">
            <button type="submit" autoFocus className="quiet-action">
              Close
            </button>
          </form>
        </header>
        <p role="status" className={error ? 'wallet-error' : undefined}>
          {error ||
            (busy
              ? waiting?.status === 'awaiting'
                ? 'Confirm the step in your wallet.'
                : 'Checking Sepolia'
              : '')}
        </p>
        {session && (
          <>
            {reviewed && (
              <ReviewDetails review={reviewed} target={session.target} />
            )}
            {walletBlocked && (
              <p>
                The connected wallet or design changed. Close this review and
                open a new one.
              </p>
            )}
            {!walletBlocked &&
              !waiting &&
              (reviewed ? (
                <button
                  type="button"
                  className="quiet-action primary-action"
                  disabled={busy}
                  onClick={() => void sign()}
                >
                  {reviewed.next.kind === 'mint'
                    ? 'Sign deployment'
                    : reviewed.next.kind === 'remove'
                      ? 'Sign removal'
                      : 'Approve in wallet'}
                </button>
              ) : (
                <button
                  type="button"
                  className="quiet-action"
                  disabled={busy}
                  onClick={() => void openReview(session.target)}
                >
                  Review next step
                </button>
              ))}
          </>
        )}
        {selectedAttempts.length > 0 && (
          <section
            aria-label="Transaction progress"
            className="wallet-progress"
          >
            <h2>Transactions</h2>
            <ol>
              {selectedAttempts
                .slice()
                .reverse()
                .map((attempt) => (
                  <li key={attempt.id}>
                    <strong>{attempt.review.next.label}</strong>
                    <span role="status">
                      {attempt.status === 'awaiting' && !busy
                        ? 'Confirmation unknown'
                        : statusLabel[attempt.status]}
                    </span>
                    {attempt.hash && (
                      <a href={explorer + 'tx/' + attempt.hash}>
                        View transaction
                      </a>
                    )}
                    {isUnsettled(attempt) &&
                      (attempt.hash || attempt.recoveryHash) && (
                        <button
                          type="button"
                          className="quiet-action"
                          onClick={() => void refresh(attempt)}
                        >
                          Check status
                        </button>
                      )}
                    {isUnsettled(attempt) &&
                      !busy &&
                      attempt.status !== 'submitted' && (
                        <form
                          className="wallet-recovery"
                          onSubmit={(event) => {
                            event.preventDefault()
                            const parsed = txHash.safeParse(manualHash.trim())
                            if (!parsed.success) {
                              setError(
                                'Enter the Sepolia transaction hash from your wallet.',
                              )
                              return
                            }
                            setError('')
                            void refresh(attempt, parsed.data)
                          }}
                        >
                          <label className="field">
                            <span>
                              {attempt.hash
                                ? 'Replacement transaction hash'
                                : 'Transaction hash from wallet activity'}
                            </span>
                            <input
                              value={manualHash}
                              onChange={(event) =>
                                setManualHash(event.currentTarget.value)
                              }
                            />
                          </label>
                          <button type="submit" className="quiet-action">
                            Find transaction
                          </button>
                        </form>
                      )}
                  </li>
                ))}
            </ol>
          </section>
        )}
        {inspection?.result && (
          <Reconciled
            attempt={inspection}
            canRemove={inspection.account === activeAccount && !waiting}
            burned={burned}
            remove={(ids) => void openReview({ kind: 'remove', ids })}
          />
        )}
      </dialog>
    </>
  )
}

function ReviewDetails({
  review,
  target,
}: {
  review: WalletReview
  target: Target
}) {
  const total = (field: 'amounts' | 'limits') =>
    [0, 1].map((i) =>
      review.positions
        .reduce((sum, position) => sum + BigInt(position[field][i]), 0n)
        .toString(),
    )
  const design = target.kind === 'mint' ? target.design : undefined
  const limits = total('limits')
  const free = review.balances.map((balance, i) =>
    (BigInt(balance) - BigInt(limits[i])).toString(),
  )
  return (
    <div className="wallet-details">
      <div className="context-strip">
        <span>Ethereum Sepolia</span>
        <span>Uniswap v4</span>
        <span>WETH/USDC</span>
        <span>{review.fee / 10000}%</span>
        <span>Wallet Mode</span>
      </div>
      <dl>
        <div>
          <dt>Signer and owner</dt>
          <dd>{review.account}</dd>
        </div>
        <div>
          <dt>Starting balances</dt>
          <dd>{pair(review.balances)}</dd>
        </div>
        <div>
          <dt>
            {design
              ? 'Exact commitment and maximum debit'
              : 'Estimated withdrawn principal'}
          </dt>
          <dd>{pair(total('amounts'))}</dd>
        </div>
        <div>
          <dt>{design ? 'Uncommitted balances' : 'Minimum withdrawal'}</dt>
          <dd>{pair(design ? free : limits)}</dd>
        </div>
        {design && (
          <div>
            <dt>Required quote reserve</dt>
            <dd>
              {design.study.reserve} {design.basis.quote.symbol}
            </dd>
          </div>
        )}
        <div>
          <dt>ETH balance</dt>
          <dd>{formatEther(BigInt(review.gasBalance))} ETH</dd>
        </div>
        <div>
          <dt>Next transaction fee cap</dt>
          <dd>{formatEther(maxFee(review))} ETH</dd>
        </div>
        <div>
          <dt>Pool price</dt>
          <dd>{measure.format(review.spot)} USDC per WETH</dd>
        </div>
        <div>
          <dt>Pool snapshot</dt>
          <dd>
            Block {review.block} at{' '}
            <time dateTime={review.observedAt}>
              {new Date(review.observedAt).toLocaleTimeString()}
            </time>
          </dd>
        </div>
        {review.quote && (
          <div>
            <dt>Pool quote</dt>
            <dd>
              {formatEther(BigInt(review.quote.input))} WETH →{' '}
              {formatUnits(BigInt(review.quote.output), 6)} USDC
            </dd>
          </div>
        )}
        {design && (
          <div>
            <dt>Maximum checkpoint error</dt>
            <dd>
              {measure.format(design.plan.maxError)} {design.basis.quote.symbol}
            </dd>
          </div>
        )}
        {design && (
          <div>
            <dt>Plan reference</dt>
            <dd>{design.plan.planId}</dd>
          </div>
        )}
      </dl>
      {design?.plan.trades.map((trade) => (
        <p key={trade.direction}>
          {trade.direction === 'base'
            ? design.basis.base.symbol
            : design.basis.quote.symbol}{' '}
          trade: {measure.format(trade.input)} input,{' '}
          {measure.format(trade.move)}% modeled price movement
        </p>
      ))}
      {design?.study.depth.kind === 'band' && (
        <p>
          Liquidity band {measure.format(design.study.depth.lower)}–
          {measure.format(design.study.depth.upper)} {design.basis.quote.symbol}
          : {measure.format(design.plan.bandMinimum ?? 0)} minimum modeled
          liquidity
        </p>
      )}
      <h2>
        {review.positions.length}{' '}
        {review.positions.length === 1 ? 'position' : 'positions'}
      </h2>
      <ul>
        {review.positions.map(
          ({ ticks, id, liquidity, amounts, limits }, i) => (
            <li key={id ?? ticks.join(':')}>
              {id ? `#${id} ` : ''}
              {design &&
                `${measure.format(design.plan.positions[i].lower)}–${measure.format(design.plan.positions[i].upper)} ${design.basis.quote.symbol} (`}
              ticks {ticks.join(' to ')}, {liquidity} raw liquidity
              {design ? ')' : ''}
              <br />
              {pair(amounts)}
              {!design && ` (minimum ${pair(limits)})`}
            </li>
          ),
        )}
      </ul>
      {!design && (
        <p>
          Removing liquidity burns the selected NFTs and returns available
          principal and fees to the owner.
        </p>
      )}
      <h2>Remaining steps</h2>
      <ol>
        {review.steps.map(({ label, kind, amounts }) => (
          <li key={label}>
            {label}
            {(kind === 'token' || kind === 'permit') && ` (${pair(amounts)})`}
            {kind === 'permit' && ', 15-minute permission'}
          </li>
        ))}
      </ol>
    </div>
  )
}

function Reconciled({
  attempt,
  canRemove,
  burned,
  remove,
}: {
  attempt: WalletAttempt
  canRemove: boolean
  burned: Set<string>
  remove: (ids: string[]) => void
}) {
  const { result, review } = attempt
  if (!result) return null
  const plannedDeltas = [0, 1].map((i) =>
    review.positions
      .reduce((sum, position) => sum - BigInt(position.amounts[i]), 0n)
      .toString(),
  )
  const expectedBalances = review.balances.map((balance, i) =>
    (BigInt(balance) + BigInt(result.deltas[i])).toString(),
  )
  const balanceDifference = result.balances.some(
    (balance, i) => balance !== expectedBalances[i],
  )
  const difference =
    result.positions.length > 0 &&
    (result.positions.length !== review.positions.length ||
      result.positions.some(
        ({ ticks, liquidity }) =>
          !review.positions.some(
            (position) =>
              position.ticks.join(':') === ticks.join(':') &&
              position.liquidity === liquidity,
          ),
      ) ||
      result.deltas.some((delta, i) => delta !== plannedDeltas[i]))
  const removable = result.positions
    .filter(({ id }) => !burned.has(id))
    .map(({ id }) => id)
  return (
    <section
      className="wallet-details wallet-progress"
      aria-label="Reconciliation"
    >
      <h2>Reconciliation</h2>
      {difference && (
        <p className="wallet-error">
          Confirmed ranges or token debits differ from the plan.
        </p>
      )}
      {balanceDifference && (
        <p className="wallet-error">
          Block-end balances differ from the reviewed balances plus the
          confirmed transfers.
        </p>
      )}
      <dl>
        {result.positions.length > 0 && (
          <div>
            <dt>Planned wallet change</dt>
            <dd>{pair(plannedDeltas)}</dd>
          </div>
        )}
        <div>
          <dt>Confirmed wallet change</dt>
          <dd>{pair(result.deltas)}</dd>
        </div>
        {result.positions.length > 0 && (
          <div>
            <dt>Planned remaining balances</dt>
            <dd>
              {pair(
                review.balances.map((balance, i) =>
                  (BigInt(balance) + BigInt(plannedDeltas[i])).toString(),
                ),
              )}
            </dd>
          </div>
        )}
        <div>
          <dt>Remaining balances at block {result.block}</dt>
          <dd>{pair(result.balances)}</dd>
        </div>
        <div>
          <dt>Transaction fee paid</dt>
          <dd>{formatEther(BigInt(result.feePaid))} ETH</dd>
        </div>
      </dl>
      {attempt.design && result.curve.length > 0 && (
        <DeployedCurve design={attempt.design} curve={result.curve} />
      )}
      {result.burned.length > 0 && (
        <p>Burned positions {result.burned.map((id) => '#' + id).join(', ')}</p>
      )}
      {result.positions.length > 0 && (
        <ul>
          {result.positions.map(
            ({ id, ticks, liquidity, owner, amounts, prices }) => {
              const planned = review.positions.find(
                (position) => position.ticks.join(':') === ticks.join(':'),
              )
              return (
                <li key={id}>
                  <a href={explorer + 'nft/' + review.next.to + '/' + id}>
                    Position #{id}
                  </a>
                  {burned.has(id) ? ' (Removed)' : ''}
                  <br />
                  Owner at confirmation {owner}
                  <br />
                  Ticks {ticks.join(' to ')} ({liquidity} raw liquidity
                  confirmed)
                  <br />
                  {prices.map((price) => measure.format(price)).join('–')} USDC
                  per WETH
                  <br />
                  Confirmed principal {pair(amounts)}
                  {planned && (
                    <>
                      <br />
                      Planned {planned.liquidity} raw liquidity:{' '}
                      {pair(planned.amounts)}
                    </>
                  )}
                  {canRemove && !burned.has(id) && (
                    <>
                      <br />
                      <button
                        type="button"
                        className="quiet-action"
                        onClick={() => remove([id])}
                      >
                        Remove #{id}
                      </button>
                    </>
                  )}
                </li>
              )
            },
          )}
        </ul>
      )}
      {canRemove && removable.length > 1 && (
        <button
          type="button"
          className="quiet-action"
          onClick={() => remove(removable)}
        >
          Remove all positions
        </button>
      )}
    </section>
  )
}

function DeployedCurve({
  design,
  curve,
}: {
  design: MintDesign
  curve: NonNullable<WalletAttempt['result']>['curve']
}) {
  const [lower, upper] = design.basis.domain
  return (
    <PrincipalComparison
      lower={lower}
      upper={upper}
      symbol={design.basis.quote.symbol}
      planned={design.plan.curve.map(({ price, compiled }) => ({
        price,
        value: compiled,
      }))}
      actual={curve
        .map(({ price, value }) =>
          design.basis.baseIsToken0
            ? { price: 1 / price, value: value / price }
            : { price, value },
        )
        .filter(({ price }) => price >= lower && price <= upper)
        .sort((a, b) => a.price - b.price)}
    />
  )
}

type PrincipalPoint = { price: number; value: number }
export function PrincipalComparison({
  lower,
  upper,
  symbol,
  planned,
  actual,
}: {
  lower: number
  upper: number
  symbol: string
  planned: PrincipalPoint[]
  actual: PrincipalPoint[]
}) {
  const lines = [planned, actual]
  if (lines[1].length < 2)
    return <p>The deployed price range no longer overlaps the compiled view.</p>
  const values = lines.flat().map(({ value }) => value)
  const price = scaleLinear([lower, upper], [49, 347])
  const principal = scaleLinear(
    [Math.min(...values), Math.max(...values)],
    [111, 12],
  ).nice(3)
  return (
    <figure className="wallet-curve">
      <figcaption>Principal at deployment ({symbol})</figcaption>
      <ul className="legend" aria-label="Deployment comparison">
        <li>
          <span className="legend-line compiled" /> Compiled
        </li>
        <li>
          <span className="legend-line deployed" /> Deployed
        </li>
      </ul>
      <svg
        viewBox="0 0 360 135"
        role="img"
        aria-label={`Compiled and deployed principal as price changes, expressed in ${symbol}.`}
      >
        <path className="plot-axis" d="M49 12V111H347" />
        {principal.ticks(3).map((value) => (
          <text
            key={value}
            x="44"
            y={principal(value)}
            textAnchor="end"
            className="axis-text"
          >
            {measure.format(value)}
          </text>
        ))}
        {[lower, (lower + upper) / 2, upper].map((value) => (
          <text
            key={value}
            x={price(value)}
            y="129"
            textAnchor="middle"
            className="axis-text"
          >
            {measure.format(value)}
          </text>
        ))}
        {lines.map((line, i) => (
          <polyline
            key={i}
            className={
              i === 0 ? 'wallet-compiled-line' : 'wallet-deployed-line'
            }
            points={line
              .map((point) => `${price(point.price)},${principal(point.value)}`)
              .join(' ')}
          />
        ))}
      </svg>
    </figure>
  )
}
