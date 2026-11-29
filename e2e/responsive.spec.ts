import { expect, freshDemo, signInAs, test } from './fixtures.ts';

/**
 * Layout at every width in the quality bar: no horizontal scroll, controls reachable and at least 24 px
 * (44 px for buttons), the counter flow usable at 360 px, 200% zoom reflow, and print of the agreement.
 */
const WIDTHS = [320, 360, 390, 412, 768, 1024, 1280, 1440, 1920] as const;
const VIEWS: Record<string, string[]> = {
  owner: ['/', '/plans', '/plan/3', '/inbox', '/setup', '/records', '/reminders'],
  attendant: ['/', '/new?customer=1&product=1&template=1'],
  amina: ['/', '/plan/2'],
};

for (const width of WIDTHS) {
  test(`no horizontal scroll and usable targets at ${width}px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 500 ? 780 : 900 });
    await freshDemo(page);
    for (const [role, views] of Object.entries(VIEWS)) {
      await signInAs(page, role);
      for (const v of views) {
        await page.goto(`/#${v}`);
        await page.waitForTimeout(350);
        const m = await page.evaluate(() => ({
          sw: document.documentElement.scrollWidth,
          cw: document.documentElement.clientWidth,
        }));
        expect(m.sw, `${role}${v} at ${width}px`).toBeLessThanOrEqual(m.cw);
        const small = await page.evaluate(() =>
          [
            ...document.querySelectorAll(
              'main button, .demo-bar button, main a.btn, main input:not([type=checkbox]):not([type=radio]), main select, nav a',
            ),
          ]
            .filter((el) => el.getClientRects().length > 0)
            .map((el) => ({
              h: el.getBoundingClientRect().height,
              w: el.getBoundingClientRect().width,
              t: (el.textContent || el.getAttribute('aria-label') || '').slice(0, 30),
            }))
            .filter((r) => r.h < 24 || r.w < 24),
        );
        expect(small, `${role}${v} at ${width}px`).toEqual([]);
      }
      await page.getByRole('button', { name: 'Sign out' }).click();
    }
  });
}

test('the counter flow fits a 360 px phone: the primary button and the agreement are reachable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await freshDemo(page);
  await signInAs(page, 'attendant');
  await page.goto('/#/new?customer=1&product=1&template=1');
  await expect(page.locator('.agreement')).toBeVisible();
  await page.getByLabel('Customer’s phone number').scrollIntoViewIfNeeded();
  await page.getByLabel('Customer’s phone number').fill('0700000101');
  await page.getByLabel(/The customer has read/).check();
  const btn = page.getByRole('button', { name: 'Agree and create the plan' });
  await btn.scrollIntoViewIfNeeded();
  const box = await btn.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 360).toBeTruthy();
  expect(box && box.height >= 44).toBeTruthy();
});

test('200% text size and zoom do not lose content (320 CSS px reflow)', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await freshDemo(page);
  await signInAs(page, 'owner');
  await page.evaluate(() =>
    document.documentElement.style.setProperty('font-size', '200%', 'important'),
  );
  for (const v of ['/', '/plan/3', '/inbox']) {
    await page.goto(`/#${v}`);
    await page.waitForTimeout(300);
    const m = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    }));
    expect(m.sw, v).toBeLessThanOrEqual(m.cw + 1);
    await expect(page.locator('#page-title')).toBeVisible();
  }
});

test('the agreement and a receipt print without navigation, demo bar or buttons', async ({
  page,
}) => {
  await freshDemo(page);
  await signInAs(page, 'owner');
  for (const v of ['/agreement/3', '/receipt/1', '/statement/3']) {
    await page.goto(`/#${v}`);
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.demo-bar')).toBeHidden();
    await expect(page.locator('nav.nav')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Print' })).toBeHidden();
    await expect(page.locator('.sheet')).toBeVisible();
    await page.emulateMedia({ media: 'screen' });
  }
});

test('reduced motion, forced colours and dark mode all render the plan page', async ({ page }) => {
  await freshDemo(page);
  await signInAs(page, 'owner');
  await page.goto('/#/plan/3');
  for (const media of [
    { reducedMotion: 'reduce' as const },
    { forcedColors: 'active' as const },
    { colorScheme: 'dark' as const },
  ]) {
    await page.emulateMedia(media);
    await expect(page.locator('.ladder')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Schedule' })).toBeVisible();
  }
});

test('rotating the phone keeps what was typed and the page state', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await freshDemo(page);
  await signInAs(page, 'attendant');
  await page.goto('/#/new?customer=1&product=1&template=1');
  await expect(page.locator('.agreement')).toBeVisible();
  await page.getByLabel('Customer’s phone number').fill('0700 000 101');
  await page.getByLabel(/The customer has read/).check();
  await page.setViewportSize({ width: 800, height: 390 });
  await expect(page.getByLabel('Customer’s phone number')).toHaveValue('0700 000 101');
  await expect(page.getByLabel(/The customer has read/)).toBeChecked();
  const m = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  expect(m.sw).toBeLessThanOrEqual(m.cw);
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator('.agreement')).toBeVisible();
});
