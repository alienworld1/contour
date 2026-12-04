import { expect, test } from '@playwright/test'
import { example } from '../../packages/contracts/compile.ts'
import { walletReview } from '../../packages/contracts/wallet.ts'

const account = '0x1000000000000000000000000000000000000001'
const other = '0x1000000000000000000000000000000000000002'
const manager = '0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4'
const snapshotId = '789a788a-b8a0-426a-9b6d-49364f2726c0'
const hash = '0x' + 'a'.repeat(64)

test('wallet review rejects stale state, recovers a pending mint after reload, and reviews owner removal', async ({
  page,
}, info) => {
  test.setTimeout(70_000)
  await page.setViewportSize({ width: 360, height: 820 })
  let signer = account
  let prompts = 0
  await page.exposeFunction('testWalletRequest', async (method: string) => {
    if (method === 'eth_chainId') return '0xaa36a7'
    if (method === 'eth_accounts' || method === 'eth_requestAccounts')
      return [signer]
    if (method === 'eth_sendTransaction') {
      prompts++
      return prompts === 1 ? 'reject' : hash
    }
    throw Error('Unexpected wallet method ' + method)
  })
  await page.addInitScript(() => {
    type TestWindow = Window & {
      testWalletRequest: (method: string) => Promise<unknown>
    }
    if (!('testWalletRequest' in window)) return
    const testWindow = window as TestWindow
    window.ethereum = {
      async request({ method }) {
        const result = await testWindow.testWalletRequest(method)
        if (result === 'reject') throw { code: 4001 }
        return result
      },
      on: (event, callback) => window.addEventListener(event, callback),
      removeListener: (event, callback) =>
        window.removeEventListener(event, callback),
    }
  })
  await page.route('**/api/snapshot?**', (route) =>
    route.fulfill({
      json: {
        ...example,
        id: snapshotId,
        market: 'sepolia',
        baseIsToken0: false,
        provenance: 'live pool',
        observedAt: new Date().toISOString(),
        balances: 'account',
        account,
        base: { ...example.base, symbol: 'WETH' },
        quote: { ...example.quote, symbol: 'USDC' },
      },
    }),
  )
  await page.route('**/api/compile', async (route) => {
    const request = route.request().postDataJSON()
    if (request.snapshotId !== snapshotId) return route.continue()
    const response = await route.fetch({
      postData: JSON.stringify({
        ...request,
        snapshotId: example.id,
        checkpoints: request.checkpoints.map(
          (point: { id: string; target: string }) =>
            point.id === 'right' ? { ...point, target: '2360' } : point,
        ),
      }),
    })
    await route.fulfill({ json: { ...(await response.json()), snapshotId } })
  })
  let stale = false
  const reviewed = (remove: boolean) => {
    const positions = [
      {
        ticks: [168720, 168780],
        liquidity: '4000',
        amounts: ['55', '0'],
        limits: ['55', '0'],
        ...(remove && { id: '111' }),
      },
      {
        ticks: [168780, 168840],
        liquidity: '4001',
        amounts: ['77', '0'],
        limits: ['77', '0'],
        ...(remove && { id: '112' }),
      },
    ]
    const step = {
      kind: remove ? 'remove' : 'mint',
      to: manager,
      label: remove ? 'Remove liquidity and burn NFTs' : 'Mint 2 positions',
      amounts: ['132', '0'],
    }
    return walletReview.parse({
      fingerprint: hash,
      account,
      block: '100',
      observedAt: new Date().toISOString(),
      sqrt: example.sqrtPriceX96,
      spot: example.spot,
      fee: 3000,
      balances: ['10000000', '0'],
      gasBalance: '1000000000000000000',
      quote: remove
        ? null
        : { input: '400000000000000', output: '18000000', zeroForOne: false },
      positions,
      steps: [step],
      next: {
        ...step,
        data: '0x12345678',
        gas: '50000',
        gasPrice: '100',
        nonce: 9,
      },
      expiresAt: Math.floor(Date.now() / 1000) + 180,
    })
  }
  let removals = 0
  await page.route('**/api/wallet/review', (route) => {
    const remove = route.request().postDataJSON().kind === 'remove'
    if (remove) removals++
    if (stale)
      return route.fulfill({
        status: 409,
        json: {
          message:
            'Pool price changed from 100 to 105 USDC. Refresh pool data and review again.',
        },
      })
    return route.fulfill({ json: reviewed(remove) })
  })
  let confirmation: 'pending' | 'unknown' | 'reconciled' = 'pending'
  await page.route('**/api/wallet/reconcile', (route) => {
    if (confirmation === 'unknown')
      return route.fulfill({ status: 503, json: { message: 'Unknown' } })
    if (confirmation === 'pending')
      return route.fulfill({ json: { status: 'pending' } })
    const burn = route.request().postDataJSON().call.kind === 'remove'
    return route.fulfill({
      json: {
        status: 'reconciled',
        result: {
          block: '102',
          sqrt: example.sqrtPriceX96,
          feePaid: '12000',
          balances: ['9999868', '0'],
          deltas: burn ? ['130', '0'] : ['-132', '0'],
          positions: burn
            ? []
            : reviewed(false).positions.map(
                ({ ticks, liquidity, amounts }, i) => ({
                  id: String(111 + i),
                  owner: account,
                  ticks,
                  liquidity,
                  amounts,
                  prices: [85, 105],
                }),
              ),
          burned: burn ? ['111', '112'] : [],
          curve: burn
            ? []
            : [
                { price: 76, value: 7 },
                { price: 100, value: 9 },
                { price: 120, value: 10 },
              ],
        },
      },
    })
  })

  await page.goto('/?market=draft')
  await expect(
    page.getByRole('button', { name: 'Review', exact: true }),
  ).toHaveCount(0)
  await page.getByText('Pool context', { exact: true }).click()
  await page.getByLabel('Study pool').selectOption('sepolia')
  await page.getByRole('button', { name: 'Connect wallet' }).click()
  await expect(page.getByText('Connected Sepolia wallet')).toBeVisible()
  await expect(page.getByTestId('compile-status')).toHaveText(
    /Compiled · [23] of 3 allowed/,
  )
  const open = page.getByRole('button', { name: 'Review', exact: true })
  const sheet = page.getByRole('dialog')
  await open.press('Enter')
  await expect(sheet.getByRole('button', { name: 'Close' })).toBeFocused()
  expect(
    await sheet.evaluate((element) => element.getBoundingClientRect().width),
  ).toBe(360)
  await page.screenshot({ path: info.outputPath('mobile-wallet-review.png') })
  const sign = sheet.getByRole('button', { name: 'Sign deployment' })
  stale = true
  await sign.click()
  await expect(
    sheet.getByText(/Pool price changed from 100 to 105/),
  ).toBeVisible()
  expect(prompts).toBe(0)
  stale = false
  await sheet.getByRole('button', { name: 'Review next step' }).click()
  await sign.click()
  await expect(
    sheet.getByText('Signature rejected', { exact: true }),
  ).toBeVisible()
  expect(prompts).toBe(1)
  await sheet.getByRole('button', { name: 'Review next step' }).click()
  await sign.evaluate((button: HTMLButtonElement) => {
    button.click()
    button.click()
  })
  await expect(sheet.getByText('Submitted', { exact: true })).toBeVisible()
  expect(prompts).toBe(2)
  await page.reload()
  await expect(page.getByText('Connected Sepolia wallet')).toBeVisible()
  await page.getByText('Wallet activity (2)', { exact: true }).click()
  await page
    .getByRole('button', { name: 'Mint 2 positions · Submitted' })
    .click()
  confirmation = 'unknown'
  await sheet.getByRole('button', { name: 'Check status' }).click()
  await expect(
    sheet.getByText('Confirmation unknown', { exact: true }),
  ).toBeVisible()
  await expect(
    sheet.getByRole('button', { name: 'Sign deployment' }),
  ).toHaveCount(0)
  expect(prompts).toBe(2)
  confirmation = 'reconciled'
  await sheet.getByRole('button', { name: 'Check status' }).click()
  await expect(sheet.getByRole('link', { name: 'Position #111' })).toBeVisible()
  await expect(sheet.getByRole('link', { name: 'Position #112' })).toBeVisible()
  await expect(
    sheet.getByRole('img', { name: /Compiled and deployed principal/ }),
  ).toBeVisible()
  signer = other
  await page.evaluate(() => dispatchEvent(new Event('accountsChanged')))
  await expect(
    sheet.getByRole('button', { name: 'Remove all positions' }),
  ).toHaveCount(0)
  signer = account
  await page.evaluate(() => dispatchEvent(new Event('accountsChanged')))
  await sheet.getByRole('button', { name: 'Remove all positions' }).click()
  await expect(
    sheet.getByRole('heading', { name: 'Review removal' }),
  ).toBeVisible()
  await expect(sheet.getByText('Minimum withdrawal')).toBeVisible()
  await sheet.getByRole('button', { name: 'Sign removal' }).click()
  await expect(sheet.getByText('Burned positions #111, #112')).toBeVisible()
  expect(removals).toBe(2)
  await sheet.press('Escape')
  await expect(sheet).toHaveCount(0)
  await expect(open).toBeDisabled()
})
