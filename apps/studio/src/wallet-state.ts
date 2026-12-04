import { useCallback, useEffect, useState } from 'react'
import { getAddress, toHex } from 'viem'
import { z } from 'zod'
import {
  txHash,
  walletAddress,
  walletAttempt,
} from '../../../packages/contracts/wallet.ts'
import type { WalletAttempt } from '../../../packages/contracts/wallet.ts'

export const sepoliaChain = '0xaa36a7'
const journalKey = 'contour-sepolia-attempts-v1'
const journal = z.array(walletAttempt)
const accountList = z.array(walletAddress)
type Address = z.infer<typeof walletAddress>
type Provider = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>
  on?(event: string, callback: () => void): void
  removeListener?(event: string, callback: () => void): void
}

declare global {
  interface Window {
    ethereum?: Provider
  }
}

export function isRejected(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 4001
  )
}

export async function walletIdentity(
  provider: Provider,
  requestAccounts = false,
) {
  const [accounts, chain] = await Promise.all([
    provider.request({
      method: requestAccounts ? 'eth_requestAccounts' : 'eth_accounts',
    }),
    provider.request({ method: 'eth_chainId' }),
  ])
  const [first] = accountList.parse(accounts)
  return {
    account: first && getAddress(first),
    chain: typeof chain === 'string' ? chain.toLowerCase() : undefined,
  }
}

export function useWallet() {
  const [identity, setIdentity] =
    useState<Awaited<ReturnType<typeof walletIdentity>>>()
  const [message, setMessage] = useState('')
  useEffect(() => {
    const provider = window.ethereum
    if (!provider) return
    let ignore = false
    let revision = 0
    const update = () => {
      const active = ++revision
      setIdentity(undefined)
      void walletIdentity(provider).then(
        (value) => {
          if (!ignore && active === revision) setIdentity(value)
        },
        () => {
          if (!ignore && active === revision) setIdentity(undefined)
        },
      )
    }
    const events = ['accountsChanged', 'chainChanged', 'disconnect']
    for (const event of events) provider.on?.(event, update)
    update()
    return () => {
      ignore = true
      for (const event of events) provider.removeListener?.(event, update)
    }
  }, [])

  async function connect(): Promise<Address | undefined> {
    const provider = window.ethereum
    setMessage('')
    if (!provider) {
      setMessage('Open Studio in a browser with an injected Ethereum wallet.')
      return
    }
    try {
      let value = await walletIdentity(provider, true)
      if (value.chain !== sepoliaChain) {
        await provider.request({
          method: 'wallet_switchEthereumChain',
          params: [{ chainId: sepoliaChain }],
        })
        value = await walletIdentity(provider)
      }
      setIdentity(value)
      if (!value.account || value.chain !== sepoliaChain) throw Error()
      return value.account
    } catch (error) {
      setMessage(
        isRejected(error)
          ? 'Wallet connection or network switch was rejected.'
          : 'Connect an Ethereum wallet on Sepolia and retry.',
      )
    }
  }

  return { identity, message, connect }
}

export function readJournal() {
  return journal.parse(JSON.parse(localStorage.getItem(journalKey) ?? '[]'))
}

export function latestWalletDesign() {
  try {
    const attempts = readJournal()
    const pending = attempts.find(
      (attempt) => attempt.design && isUnsettled(attempt),
    )
    if (pending) return pending.design
    const latest = attempts.find((attempt) => attempt.design)
    if (
      latest?.status === 'confirmed' &&
      (latest.review.next.kind === 'token' ||
        latest.review.next.kind === 'permit')
    )
      return latest.design
  } catch {
    return undefined
  }
}

export function isUnsettled(attempt: WalletAttempt) {
  return (
    attempt.status === 'awaiting' ||
    attempt.status === 'submitted' ||
    attempt.status === 'unknown' ||
    (attempt.status === 'confirmed' &&
      (attempt.review.next.kind === 'mint' ||
        attempt.review.next.kind === 'remove'))
  )
}

export function useWalletJournal() {
  const [state, setState] = useState<{
    attempts: WalletAttempt[]
    available: boolean
  }>(() => {
    try {
      return { attempts: readJournal(), available: true }
    } catch {
      return { attempts: [], available: false }
    }
  })
  const sync = useCallback(() => {
    try {
      setState({ attempts: readJournal(), available: true })
    } catch {
      setState({ attempts: [], available: false })
    }
  }, [])
  useEffect(() => {
    const listener = (event: StorageEvent) => {
      if (event.key === journalKey || event.key === null) sync()
    }
    window.addEventListener('storage', listener)
    return () => window.removeEventListener('storage', listener)
  }, [sync])
  const save = useCallback((attempt: WalletAttempt) => {
    const current = readJournal()
    const index = current.findIndex(({ id }) => id === attempt.id)
    if (index < 0) {
      current.unshift(attempt)
    } else {
      current[index] = attempt
    }
    localStorage.setItem(journalKey, JSON.stringify(current))
    setState({ attempts: current, available: true })
  }, [])
  return { ...state, save }
}

export async function sendStep(
  review: WalletAttempt['review'],
  beforePrompt: () => void,
) {
  const provider = window.ethereum
  if (!provider) throw Error('Connect the wallet again.')
  const fresh = await walletIdentity(provider)
  if (fresh.account !== review.account || fresh.chain !== sepoliaChain)
    throw Error('Wallet account or network changed. Review again.')
  const { to, data, gas, gasPrice, nonce } = review.next
  if (Date.now() / 1000 >= review.expiresAt - 15)
    throw Error('The signing window expired. Review again.')
  beforePrompt()
  return txHash.parse(
    await provider.request({
      method: 'eth_sendTransaction',
      params: [
        {
          from: fresh.account,
          to,
          data,
          value: '0x0',
          gas: toHex(BigInt(gas)),
          gasPrice: toHex(BigInt(gasPrice)),
          nonce: toHex(nonce),
          chainId: sepoliaChain,
        },
      ],
    }),
  )
}
