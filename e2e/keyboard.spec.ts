import { expect, freshDemo, signInAs, test } from './fixtures.ts';

/** Keyboard-only: the skip link, the counter flow, a dialog that traps focus and returns it, and the clock. */
test('the skip link is first and moves focus to the main content', async ({ page }) => {
  await freshDemo(page);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('main')).toBeFocused();
});

test('sign in and create a plan with the keyboard alone', async ({ page }) => {
  test.setTimeout(90_000);
  await freshDemo(page);
  await page.getByLabel('Username').focus();
  await page.keyboard.type('attendant');
  await page.keyboard.press('Tab');
  await page.keyboard.type('246810');
  await page.keyboard.press('Enter');
  await expect(page.locator('#page-title')).toHaveText('Counter');
  await page.goto('/#/new?customer=3&product=1&template=1');
  await expect(page.locator('.agreement')).toBeVisible();
  await page.getByLabel('Customer’s phone number').focus();
  await page.keyboard.type('0700000103');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.locator('#page-title')).toContainText('Otieno Demo');
});

test('a dialog traps focus, Escape closes it, and focus returns to the button that opened it', async ({
  page,
}) => {
  await freshDemo(page);
  await signInAs(page, 'owner');
  await page.goto('/#/plan/3');
  const opener = page.getByRole('button', { name: 'Ask to settle early' });
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('Tab');
    // focus stays in the dialog, or leaves to the browser's own controls; it never reaches the page behind
    expect(
      await page.evaluate(() => !document.querySelector('main')?.contains(document.activeElement)),
    ).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test('every interactive element on the plan page shows a visible focus ring', async ({ page }) => {
  await freshDemo(page);
  await signInAs(page, 'owner');
  await page.goto('/#/plan/3');
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab');
    const outline = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const cs = getComputedStyle(el);
      return { w: parseFloat(cs.outlineWidth), style: cs.outlineStyle };
    });
    expect(outline.style).not.toBe('none');
    expect(outline.w).toBeGreaterThanOrEqual(2);
  }
});
