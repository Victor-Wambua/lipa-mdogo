import {
  expect,
  freshDemo,
  openDemoDetails,
  payWithSimulator,
  signInAs,
  signOut,
  test,
} from './fixtures.ts';

/**
 * The guided "Try this" path, completed end to end in a real browser: the attendant creates a plan and the
 * customer confirms it, the customer pays the deposit by prompt, the clock moves until a late fee is charged,
 * the owner approves a reschedule, the dashboard shows the risk, and an early settlement ends in a certificate.
 */
test('the Try this path from the counter to the certificate', async ({ page, errors }) => {
  test.setTimeout(240_000);
  await freshDemo(page);

  // 1. Attendant: new plan for Amina, KES 18,000 phone, 20% down, 6 weekly instalments.
  await signInAs(page, 'attendant');
  await page.getByRole('link', { name: 'New plan' }).first().click();
  await page
    .getByLabel('Customer', { exact: true })
    .selectOption({ label: 'Amina Demo · 2547****101' });
  await page
    .getByLabel('Item', { exact: true })
    .selectOption({ label: 'Smartphone, 64 GB · KES 18,000' });
  await page
    .getByLabel('Plan', { exact: true })
    .selectOption({ label: 'Phone: 20% down, 6 weeks' });
  await page.getByRole('button', { name: 'Show the agreement' }).click();
  const agreement = page.locator('.agreement');
  await expect(agreement).toContainText('KES 18,600');
  await expect(agreement).toContainText('KES 3,600');
  await expect(agreement).toContainText('Extra cost of paying in instalments');
  await expect(agreement.getByRole('row')).toHaveCount(1 + 7 + 1);

  // a wrong number is refused beside the field; the right one agrees
  await page.getByLabel('Customer’s phone number').fill('0700000999');
  await page.getByLabel(/The customer has read the agreement/).check();
  await page.getByRole('button', { name: 'Agree and create the plan' }).click();
  await expect(page.getByText(/does not match the customer’s number/)).toBeVisible();
  await page.getByLabel('Customer’s phone number').fill('0700 000 101');
  await page.getByRole('button', { name: 'Agree and create the plan' }).click();
  await expect(page.locator('#page-title')).toContainText(/P00\d\d: Amina Demo/);
  const planUrl = page.url().split('?')[0] as string;
  await signOut(page);

  // 2. Customer: pay the deposit by prompt; "confirming" comes before "paid".
  await signInAs(page, 'amina');
  await page.goto(planUrl);
  await expect(page.locator('main')).toContainText('You are paying KES 18,600 in total');
  await payWithSimulator(page, '3600');
  await expect(page.getByText(/Receipt R-\d{6}/).first()).toBeVisible();
  await signOut(page);

  // 3. Owner: move the clock ten days; the grace days pass and one capped late fee is charged.
  await signInAs(page, 'owner');
  await page.goto(planUrl);
  await openDemoDetails(page);
  await page.getByRole('button', { name: /Move forward 7 days/ }).click();
  await expect(page.locator('.toast').first()).toContainText('The demo date is now');
  for (let i = 0; i < 3; i += 1) {
    await page.getByRole('button', { name: /Move forward 1 day/ }).click();
    await expect(page.locator('#demo-date')).toBeVisible();
  }
  await page.goto(planUrl);
  await expect(page.getByRole('heading', { name: 'Late fees' })).toBeVisible();
  await expect(page.getByRole('row', { name: /Late fee, instalment 1/ })).toContainText('KES 100');
  await signOut(page);

  // 4. Attendant records a request to move a due date; the owner approves it in the Inbox.
  await signInAs(page, 'attendant');
  await page.goto(planUrl);
  await page.getByRole('button', { name: 'Ask to move a due date' }).click();
  await page.getByLabel('Which payment').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Send the request' }).click();
  await expect(page.locator('.toast').first()).toContainText('The request is with the owner');
  await signOut(page);
  await signInAs(page, 'owner');
  await page.getByRole('link', { name: 'Inbox' }).first().click();
  await page
    .getByRole('button', { name: /^Approve: P00/ })
    .first()
    .click();
  await page.getByRole('dialog').getByRole('button', { name: 'Approve' }).click();
  await expect(page.locator('.toast').first()).toContainText('new schedule is version 2');
  await page.goto(planUrl);
  await page.getByText('Versions of the schedule').click();
  await expect(page.locator('.versions').getByText('Version 2')).toBeVisible();

  // 5. Owner: the dashboard shows the portfolio at risk in numbers and percentages.
  await page.getByRole('link', { name: 'Today' }).first().click();
  await expect(page.getByRole('heading', { name: 'Portfolio at risk' })).toBeVisible();
  await expect(page.getByRole('group', { name: /Portfolio at risk, by how late/ })).toContainText(
    '1 to 7 days late',
  );
  await expect(page.getByRole('group', { name: /Portfolio at risk, by how late/ })).toContainText(
    'Over 30 days late',
  );
  await signOut(page);

  // 6. Settle early: ask, approve, pay the exact amount, print the certificate.
  await signInAs(page, 'amina');
  await page.goto(planUrl);
  await page.getByRole('button', { name: 'Ask to settle early' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Send the request' }).click();
  await signOut(page);
  await signInAs(page, 'owner');
  await page.getByRole('link', { name: 'Inbox' }).first().click();
  await page
    .getByRole('button', { name: /^Approve: P00/ })
    .first()
    .click();
  await page.getByRole('dialog').getByRole('button', { name: 'Approve' }).click();
  await expect(page.locator('.toast').first()).toContainText('The customer pays exactly');
  await signOut(page);
  await signInAs(page, 'amina');
  await page.goto(planUrl);
  await expect(page.locator('main')).toContainText(/Approved: pay exactly KES [\d,]+/);
  await payWithSimulator(page);
  await page.goto(`${planUrl.replace('/plan/', '/certificate/')}`);
  await expect(page.getByRole('heading', { name: 'Certificate of completion' })).toBeVisible();
  await expect(page.locator('.certificate')).toContainText('has paid in full');

  expect(errors).toEqual([]);
});

test('a reload keeps the demo state, and Reset demo restores the starting data', async ({
  page,
  errors,
}) => {
  test.setTimeout(120_000);
  await freshDemo(page);
  await signInAs(page, 'owner');
  await openDemoDetails(page);
  const before = await page.locator('#demo-date').textContent();
  await page.getByRole('button', { name: /Move forward 7 days/ }).click();
  // wait for the date to change: the first value on screen is the one from before the click
  await expect(page.locator('#demo-date')).not.toHaveText(before as string);
  const moved = await page.locator('#demo-date').textContent();
  await page.reload();
  await expect(page.locator('#demo-date')).toHaveText(moved as string);
  await openDemoDetails(page);
  await page.getByRole('button', { name: 'Reset demo' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Reset demo' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to the demo' })).toBeVisible({
    timeout: 30_000,
  });
  await signInAs(page, 'owner');
  await expect(page.locator('#demo-date')).toBeVisible();
  await expect(page.locator('.demo-clock-line')).not.toContainText('ahead');
  expect(errors).toEqual([]);
});

test('no request leaves the page except to its own origin', async ({ page, hosts }) => {
  await freshDemo(page);
  await signInAs(page, 'owner');
  await page.getByRole('link', { name: 'Plans' }).first().click();
  await expect(page.locator('#page-title')).toHaveText('Plans');
  expect([...hosts]).toEqual(['localhost:4271']);
});

test('the customer pays a deposit on her own seeded plan at 390 px, with no counter step first', async ({
  page,
  errors,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 800 });
  await freshDemo(page);
  await signInAs(page, 'amina');
  await expect(page.getByRole('heading', { name: 'My plans' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Solar lighting kit/ })).toBeVisible();
  await page.getByRole('link', { name: 'Pay now' }).first().click();
  await expect(page.getByLabel('Amount to pay')).toHaveValue('1425');
  await payWithSimulator(page);
  await page.getByRole('link', { name: 'View the receipt' }).click();
  await expect(page.locator('#page-title')).toContainText('Receipt R-');
  await expect(page.locator('main')).toContainText('Deposit');
  expect(errors).toEqual([]);
});
