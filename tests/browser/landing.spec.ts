import { expect, test } from '@playwright/test'

test('landing page renders with clean copy and interactive workbench', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')

  await expect(
    page.getByRole('heading', { level: 1, name: 'Give your liquidity shape.' }),
  ).toBeVisible()
  await expect(page).toHaveTitle('Contour: Give your liquidity shape')

  // Single-line header on desktop
  const headerBox = await page.locator('.landing-header').boundingBox()
  expect(headerBox).not.toBeNull()
  expect(headerBox!.height).toBeLessThan(84)

  // Verify zero em-dashes, en-dashes, or middle dots in rendered copy
  const bodyText = await page.evaluate(() => document.body.innerText)
  expect(bodyText).not.toMatch(/[—–·]/)
  const pageTitle = await page.title()
  expect(pageTitle).not.toMatch(/[—–·]/)

  // Preset segmented switching updates modeled readouts
  const freeQuote = page.getByTestId('landing-free-quote')
  await expect(freeQuote).toContainText('487.27 USDC')
  await page.getByRole('button', { name: 'The Staircase' }).click()
  await expect(freeQuote).toContainText('839.02 USDC')
  await page.getByRole('button', { name: 'The Anchor' }).click()
  await expect(freeQuote).toContainText('825.67 USDC')
  await page.getByRole('button', { name: 'The Commons' }).click()

  // Price Scrubber updates modeled portfolio value and resets to 100
  const portfolioValue = page.getByTestId('landing-portfolio-value')
  await expect(portfolioValue).toContainText('2,000 USDC')
  const scrubber = page.getByLabel('Hypothetical price')
  await scrubber.fill('130')
  await expect(portfolioValue).not.toContainText('2,000 USDC')
  await page.getByRole('button', { name: 'Reset to 100' }).click()
  await expect(portfolioValue).toContainText('2,000 USDC')

  // The Wall toggle switches constraint cases
  await expect(
    page.getByRole('heading', {
      name: 'This curve cannot reach 39,000 here.',
    }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Reserve shortfall' }).click()
  await expect(
    page.getByRole('heading', {
      name: 'Locked reserve leaves 300 USDC for the pool.',
    }),
  ).toBeVisible()
})

test('landing navigates to /studio, preserves preset selection, and syncs theme', async ({
  page,
}) => {
  await page.route('**/api/snapshot?market=sepolia*', (route) => route.abort())
  await page.goto('/')

  // Toggle dark theme on landing page
  await page.getByRole('button', { name: 'Switch to dark theme' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  // Open studio from hero CTA
  await page.locator('.landing-hero-cta').click()
  await expect(page).toHaveURL(/\/studio$/)
  await expect(page.getByRole('button', { name: 'Start design' })).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

  // Click wordmark to return to landing
  await page.locator('a.wordmark-link').click()
  await expect(page).toHaveURL(/\/$/)
  await expect(
    page.getByRole('heading', { level: 1, name: 'Give your liquidity shape.' }),
  ).toBeVisible()

  // Preset deep link opens studio with that preset active
  const staircaseCard = page
    .locator('.landing-preset-item')
    .filter({ hasText: 'The Staircase' })
  await staircaseCard.getByRole('link', { name: 'Open in studio' }).click()
  await expect(page).toHaveURL(/\/studio\?preset=staircase$/)
  await expect(page.locator('#study-name')).toContainText('The Staircase')
})

test('landing has no horizontal overflow across desktop and mobile viewports', async ({
  page,
}) => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport)
    await page.goto('/')
    await expect(
      page.getByRole('heading', {
        level: 1,
        name: 'Give your liquidity shape.',
      }),
    ).toBeVisible()
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    )
    expect(
      overflow,
      `unexpected horizontal overflow at ${viewport.width}x${viewport.height}`,
    ).toBe(false)
  }
})
