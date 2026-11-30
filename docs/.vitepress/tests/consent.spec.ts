import { expect, test } from '@playwright/test'

const beacon = 'https://static.cloudflareinsights.com/beacon.min.js'

test('decline, opt in, and revoke across pages and open tabs', async ({ context, page }) => {
  const loads: string[] = []
  const reports: string[] = []
  await context.route(beacon, async route => {
    loads.push(route.request().frame().url())
    await route.fulfill({
      contentType: 'text/javascript',
      body: `window.addEventListener('pagehide', () => navigator.sendBeacon('/test-unload-report', 'metrics'))
             window.testBeaconReady = true`,
    })
  })
  await context.route('**/test-unload-report', async route => {
    reports.push(route.request().url())
    await route.fulfill({ status: 204 })
  })
  await context.route('https://api.github.com/**', route => route.fulfill({ status: 503 }))

  await page.goto('/')
  const banner = page.getByRole('region', { name: 'Cookie preferences' })
  await expect(banner).toBeVisible()
  await banner.getByRole('button', { name: 'Cookie preferences' }).click()
  const dialog = page.getByRole('dialog')
  const analytics = dialog.getByRole('checkbox', { name: 'Cloudflare Web Analytics' })
  await expect(dialog.getByRole('checkbox', { name: 'Essential (always on)' })).toBeDisabled()
  await expect(analytics).not.toBeChecked()
  await analytics.check()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await banner.getByRole('button', { name: 'Decline' }).click()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Cookie preferences' })).toBeVisible()
  await expect(banner).toBeHidden()

  const policy = await context.newPage()
  await policy.goto('/cookie-policy.html')
  const policyControl = policy.locator('.cookie-policy-control')
  await policyControl.click()
  const settings = policy.getByRole('dialog')
  const optional = settings.getByRole('checkbox', { name: 'Cloudflare Web Analytics' })
  await expect(optional).not.toBeChecked()
  expect(loads).toHaveLength(0)
  await optional.check()
  await settings.getByRole('button', { name: 'Save preferences' }).click()
  await expect.poll(() => loads.length).toBe(2)

  // A hard navigation with saved consent loads once in the new document.
  await policy.waitForFunction(() => Reflect.get(window, 'testBeaconReady'))
  await policy.reload()
  await expect.poll(() => loads.length).toBe(3)
  await expect.poll(() => reports.length).toBe(1)
  await policyControl.click()
  await expect(optional).toBeChecked()
  await Promise.all([page, policy].map(tab =>
    tab.waitForFunction(() => Reflect.get(window, 'testBeaconReady'))
  ))
  await optional.uncheck()
  await Promise.all([
    page.waitForEvent('load'),
    policy.waitForEvent('load'),
    settings.getByRole('button', { name: 'Save preferences' }).click(),
  ])
  await policyControl.click()
  await expect(optional).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Cookie preferences' })).toBeVisible()
  expect(loads).toHaveLength(3)
  expect(reports).toHaveLength(1)
})

test('mobile banner links to local policies and accepts analytics', async ({ context, page }) => {
  let loads = 0
  await context.route(beacon, async route => {
    loads++
    await route.fulfill({ contentType: 'text/javascript', body: '' })
  })
  await page.setViewportSize({ width: 360, height: 640 })
  await page.goto('/fr-FR/privacy-policy.html')
  const banner = page.getByRole('region', { name: 'Préférences de cookies' })
  const policy = banner.getByRole('link', { name: 'Politique relative aux cookies' })
  await expect(policy).toHaveAttribute('href', '/fr-FR/cookie-policy')
  await expect(banner.getByRole('link', { name: 'Politique de confidentialité' })).toHaveAttribute('href', '/fr-FR/privacy-policy')
  await policy.click()
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Politique relative aux cookies')
  expect(loads).toBe(0)
  await banner.getByRole('button', { name: 'Accepter' }).click()
  await expect(banner).toBeHidden()
  await expect.poll(() => loads).toBe(1)
})

test('invalid or unavailable storage starts with optional analytics off', async ({ context, page }) => {
  let requested = false
  await context.route(beacon, async route => {
    requested = true
    await route.abort()
  })
  await context.addInitScript(() => {
    localStorage.setItem('triggerfish-consent-v1', 'invalid')
    Storage.prototype.setItem = () => { throw new Error('Storage unavailable') }
  })
  await page.goto('/cookie-policy.html')
  const banner = page.getByRole('region', { name: 'Cookie preferences' })
  await banner.getByRole('button', { name: 'Decline' }).click()
  await expect(banner).toBeHidden()
  await page.reload()
  await expect(banner).toBeVisible()
  expect(requested).toBe(false)
})
