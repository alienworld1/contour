import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { expect, test } from '@playwright/test'
import type { Locator } from '@playwright/test'
import {
  createWalletClient,
  decodeAbiParameters,
  decodeFunctionData,
  erc20Abi,
  getAddress,
  http,
  isAddressEqual,
  parseAbiParameters,
  parseEther,
  parseUnits,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'
import { z } from 'zod'
import { snapshot } from '../../packages/contracts/compile.ts'
import {
  txHash,
  walletAddress,
  walletAttempt,
  walletReceipt,
} from '../../packages/contracts/wallet.ts'
import {
  candidatesFor,
  sqrtAtTick,
  startingAmounts,
  tickPrice,
} from '../../packages/protocol/math.ts'
import { sepoliaClient, sepoliaKey } from '../../packages/protocol/pools.ts'
import {
  actionsParams,
  permit2,
  permitAbi,
  poolKeyParam,
  positionAbi,
  positionManager,
  readWalletReceipt,
} from '../../packages/protocol/sepolia-wallet.ts'
import { recordSepoliaWalk } from '../../scripts/testnet/sepolia-walk.ts'

test.skip(
  process.env.CONTOUR_LIVE_SEPOLIA !== '1',
  'Opt in to dedicated Sepolia wallet transactions.',
)

const transaction = z.strictObject({
  from: walletAddress,
  to: walletAddress,
  data: z.custom<`0x${string}`>(
    (value) => typeof value === 'string' && /^0x[\da-f]+$/i.test(value),
  ),
  gas: z.string(),
  gasPrice: z.string(),
  nonce: z.string(),
  value: z.literal('0x0'),
  chainId: z.literal('0xaa36a7'),
})

test('mints two Studio ranges, reconciles them, compares the market, and removes through owner review', async ({
  page,
}) => {
  test.setTimeout(360_000)
  const local = parseEnv(readFileSync('.env', 'utf8'))
  const raw = local.EVM_PRIVATE_KEY?.trim().replace(/^0x/i, '')
  if (!raw || !/^[\da-f]{64}$/i.test(raw))
    throw Error('Set the dedicated EVM_PRIVATE_KEY in .env.')
  const account = privateKeyToAccount(`0x${raw}`)
  const wallet = createWalletClient({
    chain: sepolia,
    account,
    transport: http(
      process.env.SEPOLIA_RPC_URL ??
        local.SEPOLIA_RPC_URL ??
        'https://ethereum-sepolia-rpc.publicnode.com',
      { retryCount: 0, timeout: 15_000 },
    ),
  })
  expect(await sepoliaClient.getChainId()).toBe(sepolia.id)
  const usdcCap = parseUnits('0.7', 6)
  let feesRemaining = parseEther('0.005')
  const hashes: string[] = []
  let beforeBlock: bigint | undefined
  let mintResult: z.infer<typeof walletReceipt> | undefined
  let evidenceError: unknown

  await page.exposeFunction(
    'testWalletRequest',
    async (method: string, params: unknown[] = []) => {
      if (method === 'eth_chainId') return '0xaa36a7'
      if (method === 'eth_requestAccounts' || method === 'eth_accounts')
        return [account.address]
      if (method !== 'eth_sendTransaction')
        throw Error('Unexpected wallet method ' + method)
      const { from, to, data, gas, gasPrice, nonce } = transaction.parse(
        params[0],
      )
      expect(from).toBe(account.address)
      if (isAddressEqual(to, sepoliaKey.currency0)) {
        const call = decodeFunctionData({ abi: erc20Abi, data })
        if (call.functionName !== 'approve')
          throw Error('Unexpected USDC call.')
        expect(call.args[0]).toBe(permit2)
        expect(call.args[1]).toBeLessThanOrEqual(usdcCap)
      } else if (isAddressEqual(to, permit2)) {
        const call = decodeFunctionData({ abi: permitAbi, data })
        if (call.functionName !== 'approve')
          throw Error('Unexpected Permit2 call.')
        expect(call.args[0]).toBe(sepoliaKey.currency0)
        expect(call.args[1]).toBe(positionManager)
        expect(call.args[2]).toBeLessThanOrEqual(usdcCap)
      } else {
        expect(to).toBe(positionManager)
        const call = decodeFunctionData({ abi: positionAbi, data })
        if (call.functionName !== 'modifyLiquidities')
          throw Error('Unexpected PositionManager call.')
        const [actions, params] = decodeAbiParameters(
          actionsParams,
          call.args[0],
        )
        if (actions === '0x02020d') {
          expect(beforeBlock).toBeUndefined()
          const mintParams = parseAbiParameters(
            `${poolKeyParam}, int24, int24, uint256, uint128, uint128, address, bytes`,
          )
          let maxima = 0n
          for (const data of params.slice(0, 2)) {
            const [key, , , , usdc, weth, recipient] = decodeAbiParameters(
              mintParams,
              data,
            )
            expect(key).toEqual(sepoliaKey)
            expect(recipient).toBe(account.address)
            expect(weth).toBe(0n)
            maxima += usdc
          }
          expect(maxima).toBeLessThanOrEqual(usdcCap)
          beforeBlock = await sepoliaClient.getBlockNumber({ cacheTime: 0 })
        } else {
          expect(actions).toBe('0x030311')
          expect(mintResult?.status).toBe('reconciled')
        }
      }
      const fee = BigInt(gas) * BigInt(gasPrice)
      expect(fee).toBeLessThanOrEqual(feesRemaining)
      feesRemaining -= fee
      const hash = txHash.parse(
        await wallet.sendTransaction({
          to,
          data,
          gas: BigInt(gas),
          gasPrice: BigInt(gasPrice),
          nonce: Number(nonce),
        }),
      )
      hashes.push(hash)
      console.log('Live Studio transaction', hash)
      return hash
    },
  )
  await page.addInitScript(() => {
    const request = Reflect.get(window, 'testWalletRequest')
    window.ethereum = {
      request: ({ method, params }) => request(method, params),
    }
  })
  page.on('response', async (response) => {
    if (!response.url().endsWith('/api/wallet/reconcile') || !response.ok())
      return
    const status = walletReceipt.parse(await response.json())
    if (status.status === 'reconciled' && status.result.positions.length > 0)
      mintResult = status
    if (status.status === 'reconciled')
      console.log(
        'Live Studio reconciliation',
        JSON.stringify({
          block: status.result.block,
          positions: status.result.positions,
          burned: status.result.burned,
          balances: status.result.balances,
          deltas: status.result.deltas,
          feePaid: status.result.feePaid,
        }),
      )
  })

  const resume = txHash.optional().parse(process.env.CONTOUR_SEPOLIA_MINT)
  const sheet = page.getByRole('dialog')
  async function signReviewed(button: Locator) {
    const startingCount = hashes.length
    const changed = sheet
      .getByRole('status')
      .filter({ hasText: /Review again\.|Review the fresh values\./ })
    for (let retry = 0; retry < 4; retry++) {
      await button.click()
      await expect
        .poll(
          async () =>
            hashes.length > startingCount || (await changed.isVisible()),
          {
            timeout: 25_000,
          },
        )
        .toBe(true)
      if (hashes.length > startingCount) return
      // Signing requires a fresh explicit action after a higher fee or changed preview.
      // The injected test wallet still checks the cumulative fee and token limits.
      console.log('Live Studio refreshed the review before signing.')
    }
    throw Error('The live wallet review changed four times before submission.')
  }
  async function removePositions() {
    await sheet.getByRole('button', { name: 'Remove all positions' }).click()
    await expect(sheet.getByText('Minimum withdrawal')).toBeVisible({
      timeout: 30_000,
    })
    await signReviewed(sheet.getByRole('button', { name: 'Sign removal' }))
    await expect(sheet.getByText(/Burned positions #/)).toBeVisible({
      timeout: 80_000,
    })
  }
  if (resume) {
    const tx = await sepoliaClient.getTransaction({ hash: resume })
    expect(isAddressEqual(tx.from, account.address)).toBe(true)
    expect(tx.to && isAddressEqual(tx.to, positionManager)).toBe(true)
    const call = {
      kind: 'mint' as const,
      to: positionManager,
      data: tx.input,
      nonce: tx.nonce,
    }
    const evidence = walletReceipt.parse(
      await readWalletReceipt({ account: account.address, hash: resume, call }),
    )
    if (
      evidence.status !== 'reconciled' ||
      evidence.result.positions.length !== 2
    )
      throw Error(
        'The recovery hash must identify a reconciled Studio batch mint.',
      )
    mintResult = evidence
    const { result } = evidence
    const block = await sepoliaClient.getBlock({
      blockNumber: BigInt(result.block),
    })
    const step = {
      ...call,
      amounts: result.deltas.map((delta) => (-BigInt(delta)).toString()),
      label: 'Mint 2 positions',
    }
    const observedAt = new Date(Number(block.timestamp) * 1000).toISOString()
    const recovered = walletAttempt.parse({
      id: crypto.randomUUID(),
      account: account.address,
      status: 'submitted',
      hash: resume,
      startedAt: Date.now(),
      review: {
        fingerprint: resume,
        account: account.address,
        block: result.block,
        sqrt: result.sqrt,
        spot: result.positions[0].prices[1],
        observedAt,
        balances: result.balances,
        quote: null,
        fee: 3000,
        gasBalance: '0',
        expiresAt: Number(block.timestamp),
        next: { ...step, gas: tx.gas.toString(), gasPrice: '0' },
        steps: [step],
        positions: result.positions.map(({ ticks, liquidity, amounts }) => ({
          ticks,
          liquidity,
          amounts,
          limits: amounts,
        })),
      },
    })
    await page.addInitScript((attempt) => {
      if (!localStorage.getItem('contour-sepolia-attempts-v1'))
        localStorage.setItem(
          'contour-sepolia-attempts-v1',
          JSON.stringify([attempt]),
        )
    }, recovered)
    await page.goto('/studio')
    await page.getByText('Wallet activity (1)', { exact: true }).click()
    await page.getByRole('button', { name: /^Mint 2 positions/ }).click()
    await expect(sheet.getByRole('link', { name: /Position #/ })).toHaveCount(
      2,
      { timeout: 30_000 },
    )
    await removePositions()
    expect(hashes).toHaveLength(1)
    return
  }

  await page.goto('/studio')
  await page.getByText('Pool context', { exact: true }).click()
  await page.getByLabel('Study pool').selectOption('sepolia')
  const snapshotResponse = page.waitForResponse(
    /\/api\/snapshot\?market=sepolia/,
  )
  await page.getByRole('button', { name: 'Connect wallet' }).click()
  const basis = snapshot.parse(await (await snapshotResponse).json())
  expect(basis.base.raw).toBe('0')
  expect(BigInt(basis.quote.raw)).toBeGreaterThanOrEqual(parseUnits('9.7', 6))
  await expect(page.getByText('Connected Sepolia wallet')).toBeVisible()
  const tick = basis.coverage?.currentTick
  if (tick === undefined) throw Error('Sepolia tick coverage unavailable.')

  const aligned = Math.ceil(tick / 60) * 60
  const ticks = [2, 5, 10, 17, 25].map((offset) => aligned + offset * 60)
  const checkpoints = ticks.map((tick, i) => ({
    id: 'point-' + (i + 1),
    price: tickPrice(tick, basis),
    target: '0',
    pinned: false,
    tolerance: '0',
  }))
  const study = {
    reserve: '9',
    ceiling: 2,
    depth: { kind: 'none' },
    checkpoints,
  } as const
  const ranges = candidatesFor(basis, { ...study, checkpoints })
    .filter((candidate) => candidate.ticks[0] >= tick)
    .sort((a, b) => a.ticks[0] - b.ticks[0])
    .slice(1, 3)
    .map(({ ticks }) => ({
      ticks,
      liquidity:
        (10n ** 12n * 300_000n) / startingAmounts(ticks, 10n ** 12n, basis)[1],
    }))
  expect(ranges).toHaveLength(2)
  const free =
    BigInt(basis.quote.raw) -
    ranges.reduce(
      (sum, { ticks, liquidity }) =>
        sum + startingAmounts(ticks, liquidity, basis)[1],
      0n,
    )

  await page.getByRole('button', { name: 'Start design' }).click()
  await page.getByRole('button', { name: 'Start blank' }).click()
  await page.getByLabel('Quote reserve minimum').fill(study.reserve)
  await page
    .getByRole('group', { name: 'Max positions' })
    .getByRole('button', { name: '2', exact: true })
    .click()
  for (const [i, { price }] of checkpoints.entries()) {
    const sqrtPriceX96 = sqrtAtTick(ticks[i])
    const value = ranges.reduce(
      (total, { ticks, liquidity }) => {
        const [weth, usdc] = startingAmounts(
          ticks,
          liquidity,
          { ...basis, sqrtPriceX96 },
          false,
        )
        return total + (Number(weth) * price) / 1e18 + Number(usdc) / 1e6
      },
      Number(free) / 1e6,
    )
    await page.getByRole('button', { name: 'Add checkpoint' }).click()
    await page.getByLabel('Checkpoint price').fill(String(price))
    await page.getByLabel('Checkpoint price').press('Enter')
    await page.getByLabel('Target payoff').fill(value.toFixed(9))
    await page.getByLabel('Target payoff').press('Tab')
  }
  await expect(page.getByTestId('compile-status')).toHaveText(
    /Compiled\s+2 of 2 allowed/,
  )
  const approve = sheet.getByRole('button', { name: 'Approve in wallet' })
  const sign = sheet.getByRole('button', { name: 'Sign deployment' })
  const rpcStillPending = sheet.getByText(
    'A wallet transaction is already pending.',
    { exact: false },
  )
  const reviewNext = sheet.getByRole('button', { name: 'Review next step' })
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  for (let i = 0; i < 3; i++) {
    // A relay can briefly report different pending and mined nonces after an approval confirms.
    // Retry the read-only review and keep the same signing limits.
    for (let retry = 0; retry < 2; retry++) {
      await expect(approve.or(sign).or(rpcStillPending)).toBeVisible({
        timeout: 30_000,
      })
      if (!(await rpcStillPending.isVisible())) break
      await expect
        .poll(
          async () => {
            const [mined, pending] = await Promise.all([
              sepoliaClient.getTransactionCount({
                address: account.address,
                blockTag: 'latest',
              }),
              sepoliaClient.getTransactionCount({
                address: account.address,
                blockTag: 'pending',
              }),
            ])
            return mined === pending
          },
          { timeout: 25_000 },
        )
        .toBe(true)
      await reviewNext.click()
    }
    await expect(approve.or(sign)).toBeVisible({ timeout: 30_000 })
    if (await sign.isVisible()) break
    await signReviewed(approve)
    await expect(
      sheet.getByText('Confirmed', { exact: true }).nth(i),
    ).toBeVisible({ timeout: 70_000 })
    await reviewNext.click()
  }
  await signReviewed(sign)
  await expect(sheet.getByRole('link', { name: /Position #/ })).toHaveCount(2, {
    timeout: 75_000,
  })
  try {
    expect(mintResult?.status).toBe('reconciled')
    if (mintResult?.status !== 'reconciled' || beforeBlock === undefined)
      throw Error('Missing live mint evidence.')
    expect(mintResult.result.deltas[1]).toBe('0')
    expect(BigInt(mintResult.result.deltas[0])).toBeLessThan(0n)
    expect(
      mintResult.result.positions.every(
        ({ owner }) => owner === account.address,
      ),
    ).toBe(true)
    const trader = getAddress('0x000000000000000000000000000000000000a719')
    await recordSepoliaWalk(beforeBlock, mintResult.result, trader)
  } catch (error) {
    evidenceError = error
  } finally {
    await removePositions()
  }
  if (evidenceError) throw evidenceError
  expect(hashes.length).toBeGreaterThanOrEqual(2)
})
