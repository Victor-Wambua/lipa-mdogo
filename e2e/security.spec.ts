import { expect, freshDemo, signInAs, test } from './fixtures.ts';

test('the built page carries a content policy with no inline script and no third-party source', async ({
  page,
}) => {
  await freshDemo(page);
  const csp = await page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute('content');
  expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(csp).not.toMatch(/unsafe-inline|\*|https:\/\/(?!mpesa-gateway|gateway-sbx)/);
  expect(await page.locator('script:not([src])').count()).toBe(0);
});

test('a customer name that is markup is shown as text and runs nothing', async ({ page }) => {
  test.setTimeout(60_000);
  let dialogSeen = false;
  page.on('dialog', async (d) => {
    dialogSeen = true;
    await d.dismiss();
  });
  await freshDemo(page);
  await signInAs(page, 'attendant');
  await page.goto('/#/new');
  await page.getByText('Add a customer').click();
  await page.getByLabel('Name').fill('<img src=x onerror=alert(1)> <b>Bold</b>');
  await page.getByLabel('Phone number').fill('0700000777');
  await page.getByRole('button', { name: 'Add customer' }).click();
  await expect(
    page.locator('select option', { hasText: '<img src=x onerror=alert(1)>' }).first(),
  ).toBeAttached();
  await page.goto('/#/plans');
  expect(dialogSeen).toBe(false);
  expect(await page.locator('main img, main b').count()).toBe(0);
});

test('a duplicate customer phone is refused beside the field and names the existing customer', async ({
  page,
}) => {
  await freshDemo(page);
  await signInAs(page, 'attendant');
  await page.goto('/#/new');
  await page.getByText('Add a customer').click();
  await page.getByLabel('Name').fill('Someone Else');
  await page.getByLabel('Phone number').fill('0700 000 101');
  await page.getByRole('button', { name: 'Add customer' }).click();
  await expect(page.getByText(/already on file for Amina Demo/)).toBeVisible();
});

test('a customer cannot open the owner pages or another customer’s plan', async ({ page }) => {
  await freshDemo(page);
  await signInAs(page, 'amina');
  for (const v of ['/inbox', '/setup', '/records', '/plans', '/new']) {
    await page.goto(`/#${v}`);
    await expect(
      page.getByRole('heading', { name: 'Your role cannot open this page' }),
    ).toBeVisible();
  }
  await page.goto('/#/plan/3');
  await expect(page.getByRole('heading', { name: 'This page could not load' })).toBeVisible();
});

test('the sandbox needs an acknowledgement that is not remembered', async ({ page }) => {
  await freshDemo(page);
  await signInAs(page, 'owner');
  await page.goto('/#/plan/3?pay=1');
  await page.getByLabel(/Safaricom sandbox/).check();
  await expect(page.getByText(/sends a real prompt to the number I enter/)).toBeVisible();
  await page.getByLabel('Phone to send the prompt to').fill('0712345678');
  await page.getByRole('button', { name: 'Send the prompt' }).click();
  await expect(page.getByText('Tick this box to go on.')).toBeVisible();
  await page.reload();
  await page.getByLabel(/Safaricom sandbox/).check();
  expect(await page.getByLabel(/sends a real prompt to the number I enter/).isChecked()).toBe(
    false,
  );
});

test('the app opens offline after one visit', async ({ page, context }) => {
  test.setTimeout(60_000);
  await freshDemo(page);
  await expect
    .poll(
      () =>
        page.evaluate(
          async () => !!navigator.serviceWorker.controller && (await caches.keys()).length > 0,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Sign in to the demo' })).toBeVisible({
    timeout: 30_000,
  });
  await signInAs(page, 'owner');
  await expect(page.locator('#page-title')).toHaveText('Today');
  await context.setOffline(false);
});
