import { mkdirSync, statSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, freshDemo, openDemoDetails, signInAs, signOut, test } from './fixtures.ts';

/**
 * Evidence for docs/ACCEPTANCE.md and docs/UX-REVIEW.md: the core views at every width in the quality bar,
 * in light and dark, and every designed state at 390 and 1440 px. `npm run screenshots` regenerates them.
 */
const OUT = 'docs/screenshots';
const WIDTHS = [320, 360, 390, 412, 768, 1024, 1280, 1440, 1920] as const;
const STATE_WIDTHS = [390, 1440] as const;
const SCHEMES = ['light', 'dark'] as const;
const MAX_BYTES = 400 * 1024;

async function shot(page: Page, name: string, width: number, scheme: string): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const path = `${OUT}/${name}-${width}-${scheme}.png`;
  await page.waitForTimeout(400);
  await page.screenshot({ path, fullPage: true });
  if (statSync(path).size > MAX_BYTES) await page.screenshot({ path, fullPage: false });
  expect(statSync(path).size, path).toBeLessThan(MAX_BYTES);
}

const go = async (page: Page, hash: string) => {
  await page.goto(`/#${hash}`);
  await expect(page.locator('#page-title')).toBeVisible();
};

for (const scheme of SCHEMES) {
  for (const width of WIDTHS) {
    test(`core views at ${width}px, ${scheme}`, async ({ page }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({ width, height: width < 500 ? 800 : 900 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await freshDemo(page);
      await shot(page, 'signin', width, scheme);

      await signInAs(page, 'attendant');
      await go(page, '/new?customer=1&product=1&template=1');
      await expect(page.locator('.agreement')).toBeVisible();
      await shot(page, 'counter-agreement', width, scheme);
      await signOut(page);

      await signInAs(page, 'owner');
      await go(page, '/');
      await shot(page, 'today', width, scheme);
      await go(page, '/plan/3');
      await shot(page, 'plan', width, scheme);
      await go(page, '/plans');
      await shot(page, 'plans', width, scheme);
      await signOut(page);

      await signInAs(page, 'amina');
      await go(page, '/');
      await shot(page, 'customer-home', width, scheme);
    });
  }
}

for (const scheme of SCHEMES) {
  for (const width of STATE_WIDTHS) {
    test(`designed states at ${width}px, ${scheme}`, async ({ page }) => {
      test.setTimeout(240_000);
      page.setDefaultTimeout(15_000);
      await page.setViewportSize({ width, height: width < 500 ? 800 : 900 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await freshDemo(page);

      // attendant: counter home, validation errors on the confirmation, a possible duplicate, a request
      await signInAs(page, 'attendant');
      await go(page, '/');
      await shot(page, 'counter', width, scheme);
      await go(page, '/new?customer=3&product=1&template=1');
      await page.getByRole('button', { name: 'Agree and create the plan' }).click();
      await expect(page.getByText('This field is required.').first()).toBeVisible();
      await shot(page, 'state-form-errors', width, scheme);
      await page.getByLabel('Customer’s phone number').fill('0700000999');
      await page.getByLabel(/The customer has read the agreement/).check();
      await page.getByRole('button', { name: 'Agree and create the plan' }).click();
      await expect(page.getByText(/does not match the customer’s number/)).toBeVisible();
      await shot(page, 'state-wrong-phone', width, scheme);
      await go(page, '/plan/6');
      await page.getByRole('button', { name: 'Ask to move a due date' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await shot(page, 'state-dialog', width, scheme);
      await page.getByRole('button', { name: 'Send the request' }).click();
      await expect(page.locator('.toast').first()).toBeVisible();
      await go(page, '/plans?q=zzz');
      await shot(page, 'state-no-results', width, scheme);
      await go(page, '/reminders');
      await shot(page, 'reminders', width, scheme);
      await signOut(page);

      // owner: dashboard with the clock moved, inbox with a request, records, setup, more, documents
      await signInAs(page, 'owner');
      await go(page, '/inbox');
      await shot(page, 'inbox', width, scheme);
      await go(page, '/setup');
      await shot(page, 'setup', width, scheme);
      await go(page, '/records');
      await shot(page, 'records', width, scheme);
      await go(page, '/more');
      await shot(page, 'more', width, scheme);
      await go(page, '/agreement/3');
      await shot(page, 'doc-agreement', width, scheme);
      await go(page, '/receipt/1');
      await shot(page, 'doc-receipt', width, scheme);
      await go(page, '/statement/3');
      await shot(page, 'doc-statement', width, scheme);
      await go(page, '/handback/1');
      await shot(page, 'doc-handback', width, scheme);
      await go(page, '/certificate/2');
      await shot(page, 'doc-certificate', width, scheme);
      await go(page, '/plan/1');
      await shot(page, 'plan-defaulted', width, scheme);
      await go(page, '/plan/2');
      await shot(page, 'plan-completed', width, scheme);

      // payment states: confirming, and a success that needs a person (the exceptions queue)
      await go(page, '/plan/3?pay=1');
      await page.getByLabel('Amount to pay').fill('1500');
      await page.getByLabel('Phone to send the prompt to').fill('0712 345 678');
      await page.getByRole('button', { name: 'Send the prompt' }).click();
      await expect(page.getByRole('heading', { name: /Confirming with M-Pesa/ })).toBeVisible();
      await shot(page, 'state-confirming', width, scheme);
      await expect(page.getByRole('heading', { name: 'Paid', exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await shot(page, 'state-paid', width, scheme);
      await go(page, '/plans');
      await go(page, '/plan/3?pay=1');
      await page.getByLabel(/Safaricom sandbox/).check();
      await shot(page, 'state-sandbox-gate', width, scheme);
      await page.getByLabel(/Simulator in this browser/).check();
      await page.getByLabel('Phone to send the prompt to').fill('0712 345 678');
      await page
        .getByLabel('What the customer does', { exact: true })
        .selectOption('callback_then_query_disagree');
      await page.getByRole('button', { name: 'Send the prompt' }).click();
      await expect(
        page.getByRole('heading', { name: 'A person needs to look at this' }),
      ).toBeVisible({ timeout: 30_000 });
      await shot(page, 'state-needs-review', width, scheme);
      await go(page, '/inbox');
      await shot(page, 'inbox-exceptions', width, scheme);
      await go(page, '/');
      await openDemoDetails(page);
      await shot(page, 'state-demo-details', width, scheme);
      await page.getByRole('button', { name: /Move forward 30 days/ }).click();
      await expect(page.locator('.toast').first()).toBeVisible();
      await page.getByRole('button', { name: 'Details', exact: true }).click();
      await go(page, '/');
      await shot(page, 'today-after-clock', width, scheme);
      await signOut(page);

      // viewer and customer
      await signInAs(page, 'viewer');
      await go(page, '/');
      await shot(page, 'viewer-today', width, scheme);
      await signOut(page);
      await signInAs(page, 'amina');
      await go(page, '/plan/2');
      await shot(page, 'customer-plan', width, scheme);
      await go(page, '/plan/17?pay=1');
      await shot(page, 'customer-pay', width, scheme);
      await page.getByLabel('Phone to send the prompt to').fill('0712 345 678');
      await page.getByRole('button', { name: 'Send the prompt' }).click();
      await expect(page.getByRole('heading', { name: 'Paid', exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await shot(page, 'customer-paid', width, scheme);
      await go(page, '/inbox');
      await shot(page, 'state-forbidden', width, scheme);
    });
  }
}
