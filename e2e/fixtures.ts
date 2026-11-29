import { test as base, expect, type Page } from '@playwright/test';

/** Hosts the page may never reach in tests: the live M-Pesa gateways. CI never calls a live gateway. */
export const BLOCKED = ['workers.dev'];

export const PIN = '246810';

export const test = base.extend<{ hosts: Set<string>; errors: string[] }>({
  hosts: async ({ page }, use) => {
    const hosts = new Set<string>();
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      hosts.add(url.host);
      if (BLOCKED.some((b) => url.host.endsWith(b))) return route.abort('blockedbyclient');
      return route.continue();
    });
    await use(hosts);
  },
  errors: async ({ page }, use) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`);
    });
    await use(errors);
  },
});

export { expect };

/** A visit that starts from the seeded demo: browser storage cleared, then the page loaded again. */
export async function freshDemo(page: Page): Promise<void> {
  await page.goto('/');
  // Let the first load finish, so clearing storage and loading again never aborts a download in flight.
  await page.waitForFunction(
    () => performance.getEntriesByName('lipa:data-ready').length > 0,
    null,
    { timeout: 60_000 },
  );
  await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await new Promise<void>((resolve) => {
      const r = indexedDB.deleteDatabase('lipa-mdogo-demo');
      r.onsuccess = r.onerror = r.onblocked = () => resolve();
    });
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in to the demo' })).toBeVisible();
}

export async function signInAs(page: Page, username: string): Promise<void> {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('PIN').fill(PIN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#page-title')).toBeVisible();
}

export async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to the demo' })).toBeVisible();
}

/** Pay by prompt with the in-browser simulator and wait for "Paid". */
export async function payWithSimulator(page: Page, amount?: string): Promise<void> {
  if (amount) await page.getByLabel('Amount to pay').fill(amount);
  await page.getByLabel('Phone to send the prompt to').fill('0712 345 678');
  await page.getByRole('button', { name: 'Send the prompt' }).click();
  await expect(page.getByRole('heading', { name: /Confirming with M-Pesa/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paid', exact: true })).toBeVisible({
    timeout: 30_000,
  });
}

/** Opens the demo bar's Details panel (the full note, Try this, Reset demo and the demo clock), if it is closed. */
export async function openDemoDetails(page: Page): Promise<void> {
  const toggle = page.getByRole('button', { name: 'Details', exact: true });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(page.locator('#demo-details')).toBeVisible();
}
