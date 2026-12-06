import { expect, test } from '@playwright/test'
import { example } from '../../packages/contracts/compile.ts'

test('boots live-first into Sepolia v4 and falls back cleanly to Local draft when offline', async ({
  page,
}) => {
  await page.route('**/api/compile', async (route) => {
    const req = route.request().postDataJSON()
    if (req.snapshotId !== '11111111-1111-4111-8111-111111111111')
      return route.continue()
    const upstream = await route.fetch({
      postData: JSON.stringify({ ...req, snapshotId: example.id }),
    })
    const body = await upstream.json()
    await route.fulfill({
      json: { ...body, snapshotId: req.snapshotId },
    })
  })
  await page.route('**/api/snapshot?market=sepolia*', (route) =>
    route.fulfill({
      json: {
        ...example,
        id: '11111111-1111-4111-8111-111111111111',
        market: 'sepolia',
        provenance: 'live pool',
        reference: 'Ethereum Sepolia · Uniswap v4',
        observedAt: new Date().toISOString(),
        balances: 'example',
        baseIsToken0: false,
        base: { symbol: 'WETH', decimals: 18, raw: '10000000000000000000' },
        quote: { symbol: 'USDC', decimals: 6, raw: '1000000000' },
        liveQuote: {
          direction: 'base',
          inputRaw: '1000000000000000000',
          outputRaw: '102450000',
          inputSymbol: 'WETH',
          outputSymbol: 'USDC',
          inputDecimals: 18,
          outputDecimals: 6,
        },
      },
    }),
  )
  await page.goto('/studio')
  await expect(page.getByText('Example workspace')).toHaveCount(0)
  await expect(
    page.getByText('Synthetic balances · Evaluation only'),
  ).toHaveCount(0)
  await expect(page.getByText('Uniswap v4 Quoter')).toBeVisible()
  await expect(page.getByTestId('pool-price')).toContainText('WETH/USDC')
  await expect(page.getByTestId('compile-status')).toContainText('Compiled')

  await page.unroute('**/api/snapshot?market=sepolia*')
  await page.route('**/api/compile', async (route) => {
    const req = route.request().postDataJSON()
    if (req.snapshotId !== '11111111-1111-4111-8111-111111111111')
      return route.continue()
    const upstream = await route.fetch({
      postData: JSON.stringify({ ...req, snapshotId: example.id }),
    })
    const body = await upstream.json()
    await route.fulfill({
      json: { ...body, snapshotId: req.snapshotId },
    })
  })
  await page.route('**/api/snapshot?market=sepolia*', (route) => route.abort())
  await page.goto('/studio')
  await expect(
    page.getByRole('button', { name: 'Retry Sepolia' }),
  ).toBeVisible()
  await expect(
    page.locator('.status-chip').getByText('Local draft'),
  ).toBeVisible()
  await expect(page.getByText('Example workspace')).toHaveCount(0)
  await expect(page.getByTestId('compile-status')).toContainText('Compiled')
})

test('an explicit market choice wins over a pending startup read', async ({
  page,
}) => {
  let finish: () => void = () => {}
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  await page.route('**/api/snapshot?market=sepolia*', async (route) => {
    await pending
    await route
      .fulfill({ json: { ...example, market: 'sepolia' } })
      .catch(() => {})
  })
  const boot = page.waitForRequest('**/api/snapshot?market=sepolia*')
  await page.goto('/studio')
  await boot
  const draft = page.getByRole('button', { name: 'Draft', exact: true })
  const canceled = page.waitForEvent('requestfailed', (request) =>
    request.url().includes('/api/snapshot?market=sepolia'),
  )
  try {
    await draft.click()
    await canceled
    await expect(draft).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('pool-price')).toContainText('TOKEN/USDC')
  } finally {
    finish()
  }
})

test('edits checkpoints, uses Add point, RangeLanes, Swap Impact, compares ceilings and reverses inventory', async ({
  page,
}) => {
  await page.goto('/?market=draft')
  const status = page.getByTestId('compile-status')
  await expect(status).toContainText('Compiled')
  await expect(
    page.getByRole('region', { name: 'Compiled LP ranges' }),
  ).toBeVisible()
  await expect(
    page.getByRole('region', { name: 'Swap price impact' }),
  ).toBeVisible()

  const firstLane = page
    .getByRole('region', { name: 'Compiled LP ranges' })
    .getByRole('button')
    .first()
  await firstLane.click()
  await expect(firstLane).toHaveAttribute('aria-pressed', 'true')

  await page
    .getByRole('button', { name: 'Edit checkpoint at 146.8' })
    .press('Enter')
  const target = page.getByLabel('Target payoff')
  const baseline = await target.inputValue()
  await target.fill('2350')
  await target.press('Tab')
  await expect(status).toContainText('Compiled')
  await page.getByRole('button', { name: 'Undo', exact: true }).press('Enter')
  await expect(target).toHaveValue(baseline)
  await page.getByRole('button', { name: 'Redo', exact: true }).press('Enter')
  await expect(target).toHaveValue('2350')

  const addPoint = page.getByRole('button', { name: 'Add point' })
  await addPoint.click()
  await expect(addPoint).toHaveAttribute('aria-pressed', 'true')
  const payoffPlot = page
    .getByRole('figure', { name: /^Payoff/i })
    .locator('svg')
  const plotBox = await payoffPlot.boundingBox()
  expect(plotBox).toBeTruthy()
  if (!plotBox) throw Error('Missing payoff plot bounding box.')
  await page.mouse.click(
    plotBox.x + plotBox.width * 0.62,
    plotBox.y + plotBox.height * 0.48,
  )
  await expect(status).toContainText('Compiled')

  await page.getByText('Compare ceilings', { exact: true }).press('Enter')
  const comparison = page
    .getByRole('table')
    .filter({ has: page.getByRole('columnheader', { name: 'Ceiling' }) })
  await expect(comparison.getByRole('row').nth(2)).toContainText('1 used')
  await expect(comparison.getByRole('row').nth(3)).toContainText('2 used')
  const ceiling = page.getByRole('group', { name: 'Max positions' })
  await ceiling.getByRole('button', { name: '1', exact: true }).press('Enter')
  await expect(status).toHaveText(/Compiled\s+1 of 1 allowed/)
  await ceiling.getByRole('button', { name: '2', exact: true }).press('Enter')
  await expect(status).toHaveText(/Compiled\s+2 of 2 allowed/)

  const actual = await page.getByTestId('pool-price').innerText()
  const slider = page.getByRole('slider', { name: /Hypothetical price/i })
  const inventory = page
    .getByRole('row', { name: /quote inside LP/i })
    .getByRole('cell')
  const start = await inventory.innerText()
  let reads = 0
  page.on('request', (request) => {
    if (/\/api\/(compile|snapshot)/.test(request.url())) reads++
  })
  await slider.press('End')
  await expect(inventory).not.toHaveText(start)
  const highest = await inventory.innerText()
  await slider.press('Home')
  await expect(inventory).not.toHaveText(highest)
  await slider.press('End')
  await expect(inventory).toHaveText(highest)
  await page.getByRole('button', { name: 'Reset to pool price' }).press('Enter')
  await expect(inventory).toHaveText(start)
  await expect(page.getByTestId('pool-price')).toHaveText(actual)
  await expect(
    page.getByRole('button', {
      name: /^(Review deployment|Deploy|Sign transaction)$/i,
    }),
  ).toHaveCount(0)
  expect(reads).toBe(0)
})

test('shows the PRD concavity wall, quantified recovery, and restores attempted target via history', async ({
  page,
}) => {
  await page.goto('/?market=draft')
  await page.getByText('Pool context', { exact: true }).click()
  await page.getByLabel('Study pool').selectOption('concavity')
  await page.getByRole('button', { name: 'Open context' }).click()
  await expect(
    page.getByRole('heading', { name: 'Concavity example', exact: true }),
  ).toBeVisible()
  const wall = page.getByRole('region', { name: 'The Wall' })
  await expect(wall).toContainText(
    'Concavity sets a maximum of 38,000 QUOTE at price 3,500',
  )
  await expect(wall).toContainText('Attempted 39,000 QUOTE')
  await expect(wall).toContainText('1,000 QUOTE above the limit')
  await expect(page.getByTestId('attempted-target')).toBeVisible()
  await page.getByRole('button', { name: 'Use limit' }).press('Enter')
  await expect(wall).toHaveCount(0)
  await expect(page.getByLabel('Target payoff')).toHaveValue('38000')
  await expect(page.getByTestId('compile-status')).toContainText(
    'No added liquidity',
  )
  await page.getByRole('button', { name: 'Undo', exact: true }).press('Enter')
  await expect(page.getByLabel('Target payoff')).toHaveValue('39000')
  await expect(page.getByTestId('attempted-target')).toBeVisible()

  // Quantified recovery banner on infeasible reserve requirement.
  await page.goto('/?market=draft')
  const status = page.getByTestId('compile-status')
  await expect(status).toContainText('Compiled')
  const reserve = page.getByLabel('Quote reserve minimum')
  await reserve.fill('990')
  await reserve.press('Tab')
  const constraintWall = page.getByRole('region', { name: 'Constraint wall' })
  await expect(constraintWall).toBeVisible()
  await constraintWall
    .getByRole('button', { name: /Lower reserve to/i })
    .click()
  await expect(status).toContainText('Compiled')
})

test('starts all 4-checkpoint presets, edits pins and drags with immediate feedback and one history entry', async ({
  page,
}) => {
  await page.goto('/?market=draft')
  const status = page.getByTestId('compile-status')
  await expect(status).toContainText('Compiled')
  for (const preset of ['The Staircase', 'The Anchor', 'The Commons']) {
    await page.getByRole('button', { name: 'Start design' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page
      .getByRole('button', { name: `Use ${preset} template` })
      .press('Enter')
    await expect(
      page.getByRole('heading', { name: preset, exact: true }),
    ).toBeVisible()
    await expect(status).toContainText('Compiled')
    expect(
      await page.getByRole('button', { name: /Edit checkpoint at / }).count(),
    ).toBeGreaterThanOrEqual(4)
  }
  await page.getByRole('button', { name: 'Add checkpoint' }).press('Enter')
  await expect(page.getByLabel('Checkpoint price')).toBeFocused()
  await page.getByLabel('Checkpoint price').fill('95')
  await page.getByLabel('Checkpoint price').press('Enter')
  await expect(
    page.getByRole('button', { name: 'Edit checkpoint at 95' }),
  ).toBeVisible()
  await page.getByLabel('Pin checkpoint').press('Space')
  await expect(page.getByLabel('Target payoff')).toBeDisabled()
  await expect(page.getByLabel('Hard tolerance')).toBeVisible()
  await page.getByLabel('Pin checkpoint').press('Space')
  await page.getByRole('button', { name: 'Remove checkpoint' }).press('Enter')
  await expect(
    page.getByRole('button', { name: 'Edit checkpoint at 95' }),
  ).toHaveCount(0)
  await expect(status).toContainText('Compiled')

  const handle = page.getByTestId('handle-left')
  const box = await handle.boundingBox()
  expect(box).toBeTruthy()
  if (!box) throw Error('Missing drag handle.')
  const target = page.getByLabel('Target payoff')
  const initial = await target.inputValue()
  let requests = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/api/compile')) requests++
  })
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 12, {
    steps: 12,
  })
  await expect(target).not.toHaveValue(initial)
  await expect(status).toContainText('Editing checkpoint')
  expect(requests).toBe(0)
  await page.mouse.up()
  await expect(status).toContainText('Compiled')
  expect(requests).toBe(1)
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(target).toHaveValue(initial)
})

test('keeps the newest revision and preserves user input when a compiler request fails', async ({
  page,
}) => {
  await page.route('**/api/compile', (route) => route.abort(), { times: 1 })
  await page.goto('/?market=draft')
  const status = page.getByTestId('compile-status')
  await expect(status).toContainText('Compiler unavailable')
  await page.getByRole('button', { name: 'Retry compiler' }).click()
  await expect(status).toContainText('Compiled')
  const reserve = page.getByLabel('Quote reserve minimum')
  let release: (() => void) | undefined
  let captured = false
  await page.route('**/api/compile', async (route) => {
    if (route.request().postDataJSON().reserve !== '950')
      return route.continue()
    const upstream = await route.fetch()
    captured = true
    await new Promise<void>((resolve) => {
      release = resolve
    })
    await route.fulfill({ response: upstream }).catch(() => {})
  })
  await reserve.fill('950')
  await expect.poll(() => captured).toBe(true)
  await reserve.fill('2000')
  await expect(status).toContainText('Reserve exceeds')
  release?.()
  await expect(status).toContainText('Infeasible')
  await expect(reserve).toHaveValue('2000')
  await expect(page.getByTestId('compiled-curve')).toHaveCount(0)
})

test('fits desktop and mobile and remembers the chosen theme', async ({
  page,
}) => {
  for (const [width, height] of [
    [1440, 900],
    [1280, 800],
    [360, 780],
  ]) {
    await page.setViewportSize({ width, height })
    await page.goto('/?market=draft')
    await expect(page.getByTestId('compile-status')).toContainText('Compiled')
    await expect(
      page.getByRole('heading', { name: 'Liquidity cross-section' }),
    ).toBeVisible()
    expect(
      await page.locator('html').evaluate((element) => element.scrollWidth),
    ).toBe(width)
  }
  await page.getByText('Pool context', { exact: true }).click()
  await expect(page.getByLabel('Study pool')).toBeVisible()
  expect(
    await page.locator('html').evaluate((element) => element.scrollWidth),
  ).toBe(360)
  await page.getByRole('button', { name: 'Dark theme' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})
