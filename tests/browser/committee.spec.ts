import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { CommitteeRun } from '../../packages/contracts/committee.ts'
import { compileResult, example } from '../../packages/contracts/compile.ts'

test('confirms an inferred mandate and compares evaluated proposals with the keyboard', async ({
  page,
  request,
}) => {
  await page.route('/api/committee/status', (route) =>
    route.fulfill({
      json: { enabled: true, accessCode: false },
    }),
  )
  await page.route('/api/mandate/parse', (route) =>
    route.fulfill({
      json: {
        reserve: '420',
        ceiling: 2,
        checkpoints: null,
        depth: null,
        priority: 'payoff',
        payoffLatitude: '25',
        unresolved: [],
      },
    }),
  )
  let run: CommitteeRun | undefined
  await page.route('/api/committee', async (route) => {
    const confirmed: CommitteeRun['request'] = route.request().postDataJSON()
    expect(confirmed.design.reserve).toBe('420')
    expect(confirmed.preferences.priority).toBe('payoff')
    const response = await request.post('/api/compile', {
      data: confirmed.design,
    })
    const compiled = compileResult.parse(await response.json())
    const plans = compiled.alternatives.filter(
      (allocation) => allocation.status === 'compiled',
    )
    const one = plans.find(({ positions }) => positions.length === 1)
    const two = plans.find(({ positions }) => positions.length === 2)
    if (!one || !two) throw Error('Expected two evaluated resolutions.')
    const at = new Date().toISOString()
    run = {
      schemaVersion: 1,
      id: randomUUID(),
      model: 'Browser fixture',
      startedAt: at,
      request: confirmed,
      context: {
        spot: example.spot,
        quote: 'USDC',
        base: 'TOKEN',
        reference: 'Local draft',
      },
      status: 'complete',
      events: [
        { stage: 'Briefed', detail: 'Compiler-backed browser fixture.', at },
        { stage: 'Outcome', detail: 'SELECT', at },
      ],
      plans: [one, two],
      proposals: [
        {
          role: 'CFO',
          version: 1,
          planId: two.planId,
          objective: 'payoff',
          rationale: 'Closer payoff fit.',
        },
        {
          role: 'Market Maker',
          version: 1,
          planId: one.planId,
          objective: 'depth',
          rationale: 'Reduced terminal movement.',
        },
      ],
      challenges: [],
      decision: {
        kind: 'SELECT',
        planId: one.planId,
        explanation: 'Uses one range within the confirmed payoff latitude.',
      },
      message: null,
      usage: { requests: 0, input: 0, output: 0, solves: 1 },
    }
    await route.fulfill({
      status: 202,
      json: { ...run, status: 'running', decision: null, proposals: [] },
    })
  })
  await page.route(/\/api\/committee\/[0-9a-f-]{36}$/, (route) =>
    route.fulfill({ json: run }),
  )

  await page.goto('/?market=draft')
  await page.getByRole('button', { name: 'Start design' }).click()
  await page.getByRole('button', { name: 'Describe mandate' }).click()
  await page
    .getByRole('textbox', { name: 'Describe mandate' })
    .fill('Keep 420 USDC and favor payoff fit.')
  await page.getByRole('button', { name: 'Interpret' }).click()
  await expect(
    page.getByRole('heading', { name: 'Review inferred mandate' }),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Confirm and convene' }),
  ).toHaveCount(0)
  await page.getByRole('button', { name: 'Apply and edit' }).click()
  await expect(page.getByLabel('Quote reserve minimum')).toHaveValue('420')

  await page.getByRole('button', { name: 'Convene Committee' }).click()
  await page.getByRole('button', { name: 'Confirm and convene' }).click()
  await expect(
    page.getByRole('heading', { name: 'Plan selected' }),
  ).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'CFO', exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'Market Maker', exact: true }),
  ).toBeVisible()
  await expect(page.getByText('Evaluated frontier')).toBeVisible()
  const mover = page.getByRole('button', { name: 'Max movement (%)' })
  await mover.focus()
  await mover.press('Enter')
  await expect(
    page.getByRole('columnheader', { name: 'Max movement (%)' }),
  ).toHaveAttribute('aria-sort', 'ascending')
  await expect(mover).toBeFocused()
  const select = page.getByRole('button', {
    name: 'Show Market Maker original',
  })
  await select.press('Enter')
  await expect(select).toHaveAttribute('aria-pressed', 'true')
  const compare = page.getByLabel('Compare with')
  await compare.focus()
  await compare.press('ArrowDown')
  await expect(page.getByTestId('committee-payoff-overlay')).toHaveCount(2)
  await expect(page.getByTestId('committee-liquidity-overlay')).toHaveCount(2)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download evaluation' }).click()
  expect((await download).suggestedFilename()).toMatch(
    /^contour-evaluation-[0-9a-f]{8}\.json$/,
  )

  await page.setViewportSize({ width: 360, height: 800 })
  await expect(page.getByRole('radio', { name: 'Compare' })).toBeChecked()
  await page.getByRole('radio', { name: 'Compare' }).press('ArrowLeft')
  await expect(page.getByRole('radio', { name: 'Design' })).toBeChecked()
  await expect(
    page.getByTestId('committee-payoff-overlay').first(),
  ).toBeVisible()
  await expect
    .poll(() => page.locator('html').evaluate((element) => element.scrollWidth))
    .toBe(360)

  await page.getByRole('radio', { name: 'Design' }).press('ArrowRight')
  await page.getByRole('button', { name: 'Apply to Studio' }).click()
  const selected = page.locator('.decision-bar').getByText(/Committee plan/)
  const decision = run?.decision
  expect(decision?.kind).toBe('SELECT')
  if (decision?.kind !== 'SELECT') throw Error('Expected a selected plan.')
  await expect(selected).toContainText(decision.planId.slice(0, 6))
  await expect(page.getByTestId('compile-status')).toContainText('1 of 2')
  await expect(page.getByLabel('Quote reserve minimum')).toHaveValue('420')
  await page.getByLabel('Quote reserve minimum').fill('460')
  await expect(selected).toHaveCount(0)
  await page.getByRole('button', { name: 'Convene Committee' }).click()
  await expect(
    page.getByRole('status').getByText(/mandate or snapshot changed/),
  ).toBeVisible()
  await expect(page.getByTestId('committee-payoff-overlay')).toHaveCount(0)
})

test('keeps the Hedera reconstruction and its metrics separate from the active study', async ({
  page,
}) => {
  await page.goto('/?market=draft')
  await page.getByRole('button', { name: 'Convene Committee' }).click()
  const switcher = page.getByRole('region', {
    name: 'Committee replays',
  })
  await expect(switcher).toBeVisible()
  await switcher.getByRole('button', { name: 'Hedera: SaucerSwap V2' }).click()
  await expect(
    switcher.getByText('Reconstruction', { exact: true }),
  ).toBeVisible()
  await expect(
    switcher.getByRole('link', { name: 'Verified Hedera execution' }),
  ).toHaveAttribute('href', '/evidence/index.html#hedera')
  await expect(page.getByRole('link', { name: 'Mint #503' })).toHaveCount(0)

  const footer = page.getByRole('contentinfo', {
    name: 'Compilation and execution',
  })
  await expect(footer).toContainText('Free SAUCE')
  await expect(footer).toContainText('1,451.28665')
  await expect(footer).toContainText('91.94087809 SAUCE')
  await page.getByRole('button', { name: 'Show CFO original' }).click()
  await expect(footer).toContainText('3,204.16995')
  await expect(footer.getByTestId('compile-status')).toHaveCount(0)
  await expect(page.getByTestId('committee-payoff-overlay')).toBeVisible()

  await switcher
    .getByRole('button', {
      name: 'Competing Objectives: Challenge & Revision',
    })
    .click()
  await expect(page.getByText('Evaluated frontier')).toBeVisible()
  await page.getByRole('button', { name: 'Inspect on canvas' }).click()
  await expect(page.locator('.studio-canvas')).toBeFocused()
  await expect(page.getByTestId('committee-payoff-overlay')).toBeVisible()
  await expect(
    page.getByText('Pool snapshot expired. Refresh pool data.'),
  ).toHaveCount(0)
  await page.getByRole('button', { name: 'Return to active study' }).click()
  await expect(
    page.getByRole('button', { name: 'Return to active study' }),
  ).toHaveCount(0)
  await expect(footer).toContainText('Free USDC')
  await expect(footer.getByTestId('compile-status')).toBeVisible()
})

test('shows verified Hedera receipts and excludes unmeasured benchmark rows from misses', async ({
  page,
}) => {
  await page.goto('/evidence/index.html#hedera')
  const evidence = page.locator('#hedera')
  await expect(evidence).toContainText('f191ce89-045a-470f-8fbc-4475bec27ffd')
  await expect(evidence.getByRole('link', { name: /seq 6/ })).toHaveAttribute(
    'href',
    /mirrornode\.hedera\.com.*\/messages\/6$/,
  )
  await expect(evidence.getByRole('link', { name: /seq 7/ })).toHaveAttribute(
    'href',
    /mirrornode\.hedera\.com.*\/messages\/7$/,
  )
  const benchmark = page.locator('#committee')
  const summary = benchmark.locator('.kpi').filter({
    has: page.getByText('committee', { exact: true }),
  })
  await expect(summary).toContainText('2 correct')
  await expect(summary).toContainText('8 unmeasured')
  await expect(summary).not.toContainText('missed')
  await expect(
    benchmark.getByText(/Interrupted attempts in additional runs/),
  ).toContainText('single (2), committee (6)')
  const committeeRows = benchmark.getByRole('row').filter({
    has: page.getByRole('cell', { name: 'committee', exact: true }),
  })
  await expect(
    committeeRows.getByRole('cell', { name: 'Unmeasured' }),
  ).toHaveCount(8)
  await expect(committeeRows.getByRole('cell', { name: 'Miss' })).toHaveCount(0)
})

test('live Gemini draft and Committee decision in Studio', async ({ page }) => {
  test.skip(
    process.env.CONTOUR_LIVE_COMMITTEE !== '1',
    'Requires a configured Gemini free-tier project.',
  )
  test.setTimeout(150_000)
  await page.goto('/?market=draft')
  await page.getByRole('button', { name: 'Convene Committee' }).click()
  await page
    .getByRole('textbox', { name: 'Describe mandate' })
    .fill(
      'Keep at least 400 USDC uncommitted. Use up to 2 LP positions. Prioritize payoff fit and allow 25 USDC of payoff latitude.',
    )
  await page.getByRole('button', { name: 'Interpret' }).click()
  await expect(
    page.getByRole('heading', { name: 'Review inferred mandate' }),
  ).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Apply and edit' }).click()
  await expect(page.getByLabel('Quote reserve minimum')).toHaveValue('400')
  await expect(page.getByTestId('compile-status')).toContainText('Compiled')
  await page.getByRole('button', { name: 'Convene Committee' }).click()
  await expect(
    page.getByRole('combobox', { name: 'First priority', exact: true }),
  ).toHaveValue('payoff')
  await expect(
    page.getByRole('textbox', { name: 'Payoff latitude', exact: true }),
  ).toHaveValue('25')
  const completed = page.waitForResponse(
    async (response) =>
      /\/api\/committee\/[0-9a-f-]{36}$/.test(response.url()) &&
      response.ok() &&
      (await response.json()).status !== 'running',
    { timeout: 125_000 },
  )
  const submission = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/committee') && request.method() === 'POST',
  )
  await page.getByRole('button', { name: 'Confirm and convene' }).click()
  const mandate = (await submission).postDataJSON()
  expect(mandate.design.checkpoints).toHaveLength(4)
  expect(mandate.design.depth.kind).toBe('trade')
  const final = await (await completed).json()
  expect(
    final.decision?.kind,
    final.message ?? final.decision?.explanation,
  ).toBe('SELECT')
  await expect(
    page.getByRole('heading', { name: 'Plan selected' }),
  ).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'CFO', exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'Market Maker', exact: true }),
  ).toBeVisible()
  await expect(page.getByTestId('committee-payoff-overlay')).toBeVisible()
  await expect(page.getByTestId('committee-liquidity-overlay')).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Review', exact: true }),
  ).toHaveCount(0)
})
