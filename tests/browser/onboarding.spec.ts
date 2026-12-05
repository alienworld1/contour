import { expect, test } from '@playwright/test'

test('guides new users through presets, plain-English summaries, scenarios, The Wall, contextual help, and persistence', async ({
  page,
}) => {
  await page.goto('/?market=draft')

  const status = page.getByTestId('compile-status')
  await expect(status).toContainText('Compiled')

  const guide = page.getByRole('region', { name: 'Studio guide' })
  await expect(guide).toBeVisible()

  const summary = page.getByRole('region', { name: 'Plan summary' })
  await expect(summary).toBeVisible()
  await expect(summary).toContainText(/Keeps .* USDC free outside LP/)
  await expect(summary).toContainText(/Deploys .* across \d+ ranges?/)

  // Step 1: pick a goal in one click.
  await guide.getByRole('button', { name: /1\. Pick a goal/ }).click()
  await guide.getByRole('button', { name: 'The Staircase' }).click()
  await expect(
    page.getByRole('heading', { name: 'The Staircase', exact: true }),
  ).toBeVisible()
  await expect(status).toContainText('Compiled')
  await expect(page.getByLabel('Quote reserve minimum')).toHaveValue('200')
  await expect(summary).toContainText(/Keeps .* USDC free outside LP/)
  await expect(summary).toContainText('Matches target curve within')
  await expect(guide).toContainText('1/5 tried')

  // Quick price scenario chip updates hypothetical portfolio without recompiling.
  let compiles = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/api/compile')) compiles++
  })
  await page
    .getByRole('group', { name: 'Quick price scenarios' })
    .getByRole('button', { name: '+25%' })
    .click()
  await expect(page.locator('#studio-scrubber')).toContainText('+25% vs pool')
  await expect(summary).toContainText('At 125 (+25% vs pool): portfolio is')
  await expect(summary).toContainText('vs holding')
  await page.getByRole('button', { name: 'Reset to pool price' }).click()
  await expect(summary).not.toContainText('vs holding')
  expect(compiles).toBe(0)

  // Step 4: experience The Wall and return cleanly to the previous pool.
  await guide.getByRole('button', { name: /4\. Hit The Wall/ }).click()
  await guide.getByRole('button', { name: 'Load concavity wall' }).click()
  await expect(
    page.getByRole('heading', { name: 'Concavity example', exact: true }),
  ).toBeVisible()
  await expect(page.getByRole('region', { name: 'The Wall' })).toBeVisible()
  await guide.getByRole('button', { name: 'Back to previous pool' }).click()
  await expect(page.getByTestId('pool-price')).toContainText('TOKEN/USDC')
  await expect(status).toContainText('Compiled')

  // Contextual HelpTip opens and closes cleanly on Escape.
  const payoffHelp = page.getByRole('button', {
    name: 'About Payoff',
    exact: true,
  })
  await payoffHelp.click()
  const note = page.getByRole('note')
  await expect(note).toBeVisible()
  await expect(note).toContainText('modeled portfolio value')
  await page.keyboard.press('Escape')
  await expect(note).toBeHidden()
  await expect(payoffHelp).toBeFocused()

  // Dismissing the guide persists across reload and can be restored from the header.
  await guide.getByRole('button', { name: 'Hide guide' }).click()
  await expect(guide).toBeHidden()
  await page.reload()
  await expect(page.getByTestId('compile-status')).toContainText('Compiled')
  await expect(guide).toBeHidden()
  await page.getByRole('button', { name: 'Guide', exact: true }).click()
  await expect(guide).toBeVisible()

  // Mobile viewport stays free of horizontal overflow with guide and HelpTip open.
  await page.setViewportSize({ width: 360, height: 780 })
  await guide.getByRole('button', { name: /1\. Pick a goal/ }).click()
  await page.getByRole('button', { name: 'About Payoff', exact: true }).click()
  await expect(page.getByRole('note')).toBeVisible()
  expect(
    await page.locator('html').evaluate((element) => element.scrollWidth),
  ).toBe(360)
})
