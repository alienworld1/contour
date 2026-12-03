import { expect, test } from '@playwright/test'

test('edits the Example, explains an impossible target and recovers by keyboard', async ({
  page,
}) => {
  await page.goto('/')
  await expect(page.getByText('Example workspace')).toBeVisible()
  await expect(
    page.getByText('Synthetic balances · Evaluation only'),
  ).toBeVisible()
  await expect(page.getByRole('status')).toHaveText('Compiled · One range')
  const curve = page.getByTestId('compiled-curve')
  const baseline = await curve.getAttribute('points')

  const reserve = page.getByLabel('Quote reserve minimum')
  await reserve.fill('9500')
  await expect(page.getByRole('status')).toHaveText('Changes ready to compile')
  await expect(curve).toHaveCount(0)
  await reserve.press('Enter')
  await expect(page.getByRole('status')).toHaveText('Compiled · One range')
  expect(await curve.getAttribute('points')).not.toBe(baseline)

  const target = page.getByLabel('Target at 125 QUOTE per BASE')
  await target.fill('23000')
  const exact = page.getByRole('checkbox', {
    name: 'Require exact target at 125',
  })
  await exact.focus()
  await exact.press('Space')
  await target.press('Enter')
  await expect(page.getByRole('status')).toContainText('Infeasible')
  await expect(page.getByRole('status')).toContainText(
    'hold line caps payoff at 22,500.00 QUOTE',
  )
  await expect(curve).toHaveCount(0)
  await expect(target).toHaveValue('23000')
  await expect(
    page.getByRole('button', { name: /deploy|wallet|sign/i }),
  ).toHaveCount(0)

  await exact.focus()
  await exact.press('Space')
  await target.press('Enter')
  await expect(page.getByRole('status')).toHaveText('Compiled · One range')
  await expect(curve).toBeVisible()
})

test('supports the desktop and mobile drawing sheet and remembers the selected theme', async ({
  page,
}) => {
  for (const [width, height] of [
    [1440, 900],
    [1280, 800],
    [360, 780],
  ]) {
    await page.setViewportSize({ width, height })
    await page.goto('/')
    await expect(page.getByRole('status')).toHaveText('Compiled · One range')
    await expect(
      page.getByRole('heading', { name: 'Liquidity cross-section' }),
    ).toBeVisible()
    expect(
      await page.locator('html').evaluate((element) => element.scrollWidth),
    ).toBe(width)
  }
  await page.getByRole('button', { name: 'Dark theme' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})

test('keeps revised input and retries after an unavailable compiler', async ({
  page,
}) => {
  await page.route('**/api/compile', (route) => route.abort(), { times: 1 })
  await page.goto('/')
  await expect(page.getByRole('status')).toContainText('Compiler unavailable')
  const reserve = page.getByLabel('Quote reserve minimum')
  await reserve.fill('9500')
  await page.getByRole('button', { name: 'Compile' }).click()
  await expect(page.getByRole('status')).toHaveText('Compiled · One range')
  await expect(reserve).toHaveValue('9500')
})
