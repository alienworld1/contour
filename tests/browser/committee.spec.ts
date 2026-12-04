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
        reserve: '4600',
        ceiling: 2,
        checkpoints: null,
        depth: null,
        priority: 'payoff',
        payoffLatitude: '150',
        unresolved: [],
      },
    }),
  )
  let run: CommitteeRun | undefined
  await page.route('/api/committee', async (route) => {
    const confirmed: CommitteeRun['request'] = route.request().postDataJSON()
    expect(confirmed.design.reserve).toBe('4600')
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
        quote: 'QUOTE',
        base: 'BASE',
        reference: 'Synthetic balances',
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
        planId: two.planId,
        explanation: 'Follows the confirmed payoff priority.',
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

  await page.goto('/')
  await page.getByRole('button', { name: 'Start design' }).click()
  await page.getByRole('button', { name: 'Describe mandate' }).click()
  await page
    .getByRole('textbox', { name: 'Describe mandate' })
    .fill('Keep 4600 QUOTE and favor payoff fit.')
  await page.getByRole('button', { name: 'Interpret' }).click()
  await expect(
    page.getByRole('heading', { name: 'Inferred · confirm' }),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Confirm and convene' }),
  ).toBeDisabled()
  await page.getByRole('button', { name: 'Apply and edit' }).click()
  await expect(page.getByLabel('Quote reserve minimum')).toHaveValue('4600')

  await page.getByRole('button', { name: 'Convene Committee' }).click()
  await page.getByRole('button', { name: 'Confirm and convene' }).click()
  await expect(
    page.getByRole('heading', { name: 'Plan selected' }),
  ).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'CFO · Original' }),
  ).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'Market Maker · Original' }),
  ).toBeVisible()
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

  await page.getByRole('button', { name: 'Back to design' }).click()
  await expect(page.getByLabel('Quote reserve minimum')).toHaveValue('4600')
  await page.getByLabel('Quote reserve minimum').fill('4700')
  await page.getByRole('button', { name: 'Convene Committee' }).click()
  await expect(
    page.getByRole('status').getByText(/mandate or snapshot changed/),
  ).toBeVisible()
  await expect(page.getByTestId('committee-payoff-overlay')).toHaveCount(0)
})

test('live Gemini draft and Committee decision in Studio', async ({ page }) => {
  test.skip(
    process.env.CONTOUR_LIVE_COMMITTEE !== '1',
    'Requires a configured Gemini free-tier project.',
  )
  test.setTimeout(150_000)
  await page.goto('/')
  await page.getByRole('button', { name: 'Convene Committee' }).click()
  await page
    .getByRole('textbox', { name: 'Describe mandate' })
    .fill(
      'Keep at least 4500 QUOTE uncommitted. Use up to 2 LP positions. Prioritize payoff fit and allow 150 QUOTE of payoff latitude.',
    )
  await page.getByRole('button', { name: 'Interpret' }).click()
  await expect(
    page.getByRole('heading', { name: 'Inferred · confirm' }),
  ).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Apply and edit' }).click()
  await expect(page.getByLabel('Quote reserve minimum')).toHaveValue('4500')
  await expect(page.getByTestId('compile-status')).toContainText('Compiled')
  await page.getByRole('button', { name: 'Convene Committee' }).click()
  await expect(
    page.getByRole('combobox', { name: 'First priority', exact: true }),
  ).toHaveValue('payoff')
  await expect(
    page.getByRole('textbox', { name: 'Payoff latitude', exact: true }),
  ).toHaveValue('150')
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
  expect(mandate.design.checkpoints).toHaveLength(2)
  expect(mandate.design.depth.kind).toBe('trade')
  const final = await (await completed).json()
  console.info(
    JSON.stringify({
      model: final.model,
      decision: final.decision,
      proposals: final.proposals,
      challenges: final.challenges,
      usage: final.usage,
      message: final.message,
    }),
  )
  expect(
    final.decision?.kind,
    final.message ?? final.decision?.explanation,
  ).toBe('SELECT')
  await expect(
    page.getByRole('heading', { name: 'Plan selected' }),
  ).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'CFO · Original' }),
  ).toBeVisible()
  await expect(
    page.getByRole('heading', { name: 'Market Maker · Original' }),
  ).toBeVisible()
  await expect(page.getByTestId('committee-payoff-overlay')).toBeVisible()
  await expect(page.getByTestId('committee-liquidity-overlay')).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Review', exact: true }),
  ).toHaveCount(0)
})
