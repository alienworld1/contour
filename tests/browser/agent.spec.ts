import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { example } from '../../packages/contracts/compile.ts'
import type { AgentActivity } from '../../packages/contracts/agent.ts'

test('public Studio offers advisory Hedera context without operator actions', async ({
  page,
}) => {
  await page.route('/api/operator-status', (route) =>
    route.fulfill({ json: { enabled: false } }),
  )
  await page.goto('/?market=draft')
  await expect(
    page.getByRole('button', { name: 'Hedera activity' }),
  ).toHaveCount(0)
  await page.getByText('Pool context', { exact: true }).click()
  await page.getByLabel('Study pool').selectOption('hedera')
  await expect(
    page.getByRole('button', { name: 'Connect Hedera operator' }),
  ).toHaveCount(0)
})

test('operator authorizes from the Studio and inspects the HCS receipt and separate removal', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 })
  const code = 'fixture-code-with-private-length'
  const address = '0x0000000000000000000000000000000000000100'
  const verified = {
    ...example,
    id: randomUUID(),
    market: 'hedera',
    account: address,
    balances: 'account',
    provenance: 'live pool',
    observedAt: new Date().toISOString(),
    gas: { symbol: 'HBAR', amount: '10' },
    base: { ...example.base, symbol: 'WHBAR' },
    quote: { ...example.quote, symbol: 'SAUCE' },
  }
  const entry: AgentActivity = {
    id: randomUUID(),
    status: 'reconciled',
    busy: false,
    revoked: false,
    expires: Date.now() + 60_000,
    decision: 'SELECT',
    canRetryAudit: true,
    canRecover: false,
    auditIssue: 'HCS outcome publication failed.',
    steps: [
      {
        kind: 'decision',
        index: 0,
        target: '0.0.257',
        label: 'Publish HCS decision',
        id: '0.0.256-1234567890-000000001',
        state: 'confirmed',
        audit: {
          topic: '0.0.257',
          sequence: '8',
          timestamp: '1234567890.000000001',
        },
      },
      {
        kind: 'mint',
        index: 0,
        target: '0.0.1308184',
        label: 'Mint range 1',
        id: '0.0.256-1234567890-000000002',
        state: 'confirmed',
        position: {
          serial: '31',
          owner: '0.0.256',
          ticks: [-7260, -7200],
          liquidity: '4000000',
          amounts: ['30000', '0'],
          debits: ['30000', '0'],
        },
      },
    ],
  }
  await page.route('/api/operator-status', (route) =>
    route.fulfill({ json: { enabled: true } }),
  )
  await page.route('/api/committee/status', (route) =>
    route.fulfill({ json: { enabled: true, accessCode: false } }),
  )
  await page.route('**/api/snapshot?*', (route) => {
    expect(new URL(route.request().url()).searchParams.get('address')).toBe(
      address,
    )
    return route.fulfill({ json: verified })
  })
  await page.route('/api/agent/account', (route) => {
    expect(route.request().headers()['x-contour-operator']).toBe(code)
    return route.fulfill({
      json: { address, account: '0.0.256', topic: '0.0.257' },
    })
  })
  let recorded = false
  await page.route('/api/agent/activity', (route) =>
    route.fulfill({ json: recorded ? [entry] : [] }),
  )
  await page.route('/api/agent/review/' + entry.id, (route) => {
    expect(route.request().postDataJSON()).toEqual({ serial: '31' })
    return route.fulfill({
      json: {
        id: randomUUID(),
        serial: '31',
        liquidity: '4000000',
        minimum: ['29000', '0'],
        fee: '110000000',
        expires: Date.now() + 45_000,
      },
    })
  })
  await page.route('/api/agent/activity/' + entry.id, (route) => {
    expect(route.request().postDataJSON()).toEqual({ action: 'audit' })
    entry.auditIssue = undefined
    entry.canRetryAudit = false
    return route.fulfill({ json: entry })
  })
  await page.route('/api/committee', async (route) => {
    const body = route.request().postDataJSON()
    expect(body.authorization).toEqual({
      recipient: address,
      maxTokens: ['100000000', '0'],
      minQuote: '400000000',
      gasBuffer: '100000000',
      maxFees: '500000000',
      maxTransactions: 6,
      maxPositions: 2,
      minutes: 10,
    })
    expect(route.request().headers()['x-contour-operator']).toBe(code)
    recorded = true
    await route.fulfill({
      status: 202,
      json: {
        schemaVersion: 1,
        id: entry.id,
        model: 'Browser fixture',
        startedAt: new Date().toISOString(),
        request: {
          schemaVersion: body.schemaVersion,
          design: body.design,
          preferences: body.preferences,
        },
        context: {
          spot: 100,
          base: 'WHBAR',
          quote: 'SAUCE',
          reference: 'Browser fixture',
        },
        status: 'complete',
        events: [],
        plans: [],
        proposals: [],
        challenges: [],
        decision: null,
        message: null,
        usage: { requests: 0, input: 0, output: 0, solves: 0 },
      },
    })
  })
  await page.goto('/?market=draft')
  await page.getByRole('button', { name: 'Hedera activity' }).press('Enter')
  const sheet = page.getByRole('dialog', { name: 'Hedera activity' })
  await sheet.getByLabel('Private operator code').fill(code)
  await sheet.getByRole('button', { name: 'Connect operator' }).press('Enter')
  await expect(sheet.getByText('No authorized runs.')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(
    page.getByRole('button', { name: 'Hedera activity' }),
  ).toBeFocused()
  await page.getByText('Pool context', { exact: true }).click()
  await page.getByLabel('Study pool').selectOption('hedera')
  await page
    .getByRole('button', { name: 'Use Hedera operator account' })
    .click()
  await expect(page.getByText('Connected Hedera operator')).toBeVisible()
  await page.getByRole('button', { name: 'Convene Committee' }).click()
  await page.getByRole('button', { name: 'Authorize agent execution' }).click()
  const limits = page.getByRole('dialog', { name: 'Authorize agent execution' })
  for (const [label, value] of [
    ['Maximum WHBAR commitment', '1'],
    ['Maximum SAUCE commitment', '0'],
    ['Minimum quote reserve (SAUCE)', '400'],
    ['Minimum HBAR gas buffer', '1'],
    ['Maximum fees (HBAR)', '5'],
    ['Maximum positions', '2'],
    ['Maximum transactions, including HCS', '6'],
    ['Authorization expires in (minutes)', '10'],
  ])
    await limits.getByLabel(label, { exact: true }).fill(value)
  await limits
    .getByRole('button', { name: 'Authorize and convene' })
    .press('Enter')
  await expect(limits).toBeHidden()
  await page.getByRole('button', { name: 'Hedera activity' }).click()
  await sheet
    .getByRole('button', { name: /SELECT\s+Positions reconciled/ })
    .click()
  await expect(sheet.getByText('HCS outcome publication failed.')).toBeVisible()
  await expect(sheet.getByRole('link', { name: 'Sequence 8' })).toHaveAttribute(
    'href',
    /hashscan.io\/testnet\/transaction/,
  )
  await sheet.getByRole('button', { name: 'Retry HCS outcome' }).click()
  await expect(sheet.getByText('HCS outcome publication failed.')).toBeHidden()
  await sheet.getByRole('button', { name: 'Review removal #31' }).click()
  await expect(
    page
      .getByRole('dialog', { name: 'Review removal' })
      .getByRole('button', { name: 'Confirm removal' }),
  ).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    360,
  )
})
