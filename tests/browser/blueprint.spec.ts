import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import {
  absoluteUnits,
  createBlueprint,
  emptyPreferences,
  maxBlueprintBytes,
  parseBlueprint,
  relativeUnits,
} from '../../packages/contracts/blueprint.ts'
import {
  compileRequest,
  compileResult,
  example,
  snapshot,
} from '../../packages/contracts/compile.ts'
import type { Snapshot } from '../../packages/contracts/compile.ts'

const design = createBlueprint(
  'Manual study',
  {
    reserve: '3000',
    ceiling: 2,
    depth: { kind: 'none' },
    checkpoints: [
      { id: 'left', price: 90, target: '18000', pinned: false, tolerance: '0' },
      {
        id: 'right',
        price: 110,
        target: '20200',
        pinned: false,
        tolerance: '0',
      },
    ],
  },
  emptyPreferences,
  example,
  relativeUnits,
  'right',
)
const fixtureLink =
  '/#blueprint=' + Buffer.from(JSON.stringify(design)).toString('base64url')

test('persists edit history, downloads intent, and confirms a fragment link in a fresh browser', async ({
  browser,
  context,
  page,
}, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto('/')
  const status = page.getByTestId('compile-status')
  await expect(status).toContainText('Compiled')
  const reserve = page.getByLabel('Quote reserve minimum')
  await reserve.fill('4200')
  await reserve.press('Tab')
  await expect(status).toContainText('Compiled')
  await page.reload()
  await expect(reserve).toHaveValue('4200')
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(reserve).toHaveValue('4500')
  await page.getByRole('button', { name: 'Redo', exact: true }).click()
  await expect(reserve).toHaveValue('4200')

  await page.getByRole('button', { name: 'Share', exact: true }).click()
  const share = page.getByRole('dialog', { name: 'Share blueprint' })
  await expect(
    share.getByRole('img', { name: /Blueprint drawing/ }),
  ).toBeVisible()
  for (const label of [
    'Payoff coordinates',
    'Reserve units',
    'Trade input units',
  ])
    await share.getByLabel(label).selectOption('absolute')
  const download = page.waitForEvent('download')
  await share.getByRole('button', { name: 'Export .contour' }).click()
  const exported = await download
  const path = await exported.path()
  expect(exported.suggestedFilename()).toBe('the-commons.contour')
  const text = await readFile(path, 'utf8')
  const blueprint = parseBlueprint(text)
  expect(blueprint.units).toEqual(absoluteUnits)
  expect(blueprint.study.reserve).toBe('4200')
  for (const word of [
    'account',
    'balance',
    'secret',
    'authorization',
    'planId',
    'snapshotId',
  ])
    expect(text).not.toContain(word)
  await share.getByRole('button', { name: 'Copy link' }).click()
  await expect(share.getByRole('status')).toHaveText('Blueprint link copied.')
  const url = new URL(await page.evaluate(() => navigator.clipboard.readText()))
  expect(url.search).toBe('')
  const fragment = url.hash.split('=')[1]
  expect(
    JSON.parse(Buffer.from(fragment, 'base64url').toString('utf8')),
  ).toEqual(blueprint)

  const recipient = await browser.newPage({
    extraHTTPHeaders: testInfo.project.use.extraHTTPHeaders,
  })
  try {
    await recipient.goto(url.href)
    const incoming = recipient.getByRole('dialog', { name: 'Import blueprint' })
    await expect(incoming).toBeVisible()
    await incoming.getByRole('button', { name: 'Preview translation' }).click()
    await expect(incoming).toContainText('4200 QUOTE')
    await expect(recipient.getByLabel('Quote reserve minimum')).toHaveValue(
      '4500',
    )
    await incoming.getByRole('button', { name: 'Confirm and compile' }).click()
    await expect(recipient.getByLabel('Quote reserve minimum')).toHaveValue(
      '4200',
    )
    await expect(recipient.getByTestId('compile-status')).toContainText(
      'Compiled',
    )
    expect(new URL(recipient.url()).hash).toBe('')
  } finally {
    await recipient.close()
  }
  await share.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'Start design' }).click()
  await page.getByLabel('Blueprint file').setInputFiles(path)
  await expect(
    page.getByRole('dialog', { name: 'Import blueprint' }),
  ).toBeVisible()
})

test('rejects malformed and oversized files and fragments without replacing edits', async ({
  page,
}) => {
  await page.goto('/#blueprint=' + 'a'.repeat(8193))
  await expect(
    page.getByRole('status').filter({ hasText: '8 KiB' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Start design' }).click()
  const input = page.getByLabel('Blueprint file')
  for (const [data, error] of [
    ['{', 'valid JSON'],
    [' '.repeat(maxBlueprintBytes + 1), '16 KiB'],
  ]) {
    await input.setInputFiles({
      name: 'invalid.contour',
      mimeType: 'application/json',
      buffer: Buffer.from(data),
    })
    await expect(page.getByRole('dialog').getByRole('status')).toContainText(
      error,
    )
  }
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('Quote reserve minimum')).toHaveValue('4500')
})

for (const market of ['sepolia', 'hedera'] as const) {
  test(`rebinds a shared study to ${market} and compiles after confirmation`, async ({
    page,
  }) => {
    test.skip(
      process.env.CONTOUR_LIVE_BLUEPRINT !== '1',
      'Requires public testnet RPC reads.',
    )
    test.setTimeout(70_000)
    await page.goto(fixtureLink)
    const incoming = page.getByRole('dialog', { name: 'Import blueprint' })
    await incoming.getByLabel('Destination pool').selectOption(market)
    const read = page.waitForResponse((response) =>
      response.url().includes('/api/snapshot?'),
    )
    await incoming.getByRole('button', { name: 'Preview translation' }).click()
    const response = await read
    expect(response.status()).toBe(200)
    const basis: Snapshot = snapshot.parse(await response.json())
    expect(basis.market).toBe(market)
    expect(basis.balances).toBe('example')
    await expect(incoming).toContainText(basis.quote.symbol)
    await expect(page.getByText('Example workspace')).toBeVisible()
    const compile = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/compile') &&
        compileRequest.safeParse(response.request().postDataJSON()).data
          ?.snapshotId === basis.id,
    )
    await incoming.getByRole('button', { name: 'Confirm and compile' }).click()
    const compiled = await compile
    expect(compiled.status()).toBe(200)
    const result = compileResult.parse(await compiled.json())
    expect(result.alternatives[2].status).toBe('compiled')
    await expect(page.getByTestId('compile-status')).toContainText('Compiled')
    expect(
      await page.getByRole('button', { name: 'Review', exact: true }).count(),
    ).toBe(0)
    console.log(
      'Blueprint portability',
      JSON.stringify({
        market,
        reference: basis.reference,
        observedAt: basis.observedAt,
        base: basis.base.symbol,
        quote: basis.quote.symbol,
        spot: basis.spot,
        request: compileRequest.parse(compiled.request().postDataJSON()),
        selected: result.alternatives[2],
        solveMs: result.solveMs,
      }),
    )
  })
}
