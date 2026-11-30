import { expect, test } from '@playwright/test'

for (const [locale, policy, decline] of [
  ['', 'privacy-policy', 'Decline'],
  ['', 'terms-of-service', 'Decline'],
  ['fr-FR/', 'privacy-policy', 'Refuser'],
] as const) {
  test(`first footer click opens /${locale}${policy} at the top`, async ({ page }) => {
    if (locale === 'fr-FR/') await page.setViewportSize({ width: 390, height: 700 })
    await page.goto('/' + locale)
    await page.getByRole('region').getByRole('button', { name: decline }).click()
    const link = page.locator(`.VPFooter a[href="/${locale}${policy}"]`)
    await link.scrollIntoViewIfNeeded()
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0)

    // A fresh document prevents the homepage's scroll offset from carrying over.
    const homeDocument = await page.evaluate(() => performance.timeOrigin)
    await link.click()
    await page.waitForURL('**/' + locale + policy + '.html')
    await expect(page.locator('.settings-link')).toBeAttached()
    expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(homeDocument)
    await expect(page.locator('main h1')).toBeInViewport()
    expect(await page.evaluate(() => window.scrollY)).toBe(0)

    await page.goBack()
    await expect(page).toHaveURL(new RegExp('/' + locale + '$'))
    await expect(link).toBeInViewport()
  })
}

test('the privacy banner link opens at the top and policy section links still scroll', async ({ page }) => {
  await page.goto('/')
  const banner = page.getByRole('region', { name: 'Cookie preferences' })
  await banner.getByRole('link', { name: 'Privacy Policy' }).click()
  await expect(page.locator('h1#privacy-policy')).toBeInViewport()
  await banner.getByRole('button', { name: 'Decline' }).click()
  const toc = page.locator('.vp-doc a[href="#table-of-contents"]').first()
  await toc.click()
  await expect(page.locator('h2#table-of-contents')).toBeInViewport()
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
})
