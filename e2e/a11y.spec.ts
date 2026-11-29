import AxeBuilder from '@axe-core/playwright';
import { writeFileSync, mkdirSync } from 'node:fs';
import { expect, freshDemo, openDemoDetails, signInAs, test } from './fixtures.ts';

/**
 * Runs axe (WCAG 2.2 A and AA rules plus best practice) on every view at 320 and 1440 CSS px, in light and
 * dark. Zero serious or critical violations are allowed; minor and moderate ones are listed in the results
 * file that docs/ACCEPTANCE.md quotes.
 */
const WIDTHS = [320, 1440] as const;
const SCHEMES = ['light', 'dark'] as const;

const NEW_PLAN = '/new?customer=1&product=1&template=1';
const VIEWS: Record<string, string[]> = {
  owner: [
    '/',
    '/plans',
    '/plans?status=active&q=a',
    '/plan/3',
    '/plan/1',
    '/inbox',
    '/more',
    '/reminders',
    '/setup',
    '/records',
    '/statement/3',
    '/agreement/3',
    '/receipt/1',
    '/handback/1',
    '/certificate/2',
  ],
  attendant: ['/', NEW_PLAN, '/plans'],
  viewer: ['/', '/plans', '/records', '/inbox'],
  amina: ['/', '/plan/2', '/plan/17?pay=1'],
};

const results: {
  role: string;
  view: string;
  width: number;
  scheme: string;
  violations: { id: string; impact: string; nodes: number; help: string }[];
}[] = [];

for (const width of WIDTHS) {
  for (const scheme of SCHEMES) {
    test(`axe: every view at ${width}px, ${scheme}`, async ({ page }) => {
      test.setTimeout(300_000);
      await page.setViewportSize({ width, height: width < 500 ? 740 : 900 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await freshDemo(page);
      const scan = async (role: string, view: string) => {
        const r = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
          .analyze();
        results.push({
          role,
          view,
          width,
          scheme,
          violations: r.violations.map((v) => ({
            id: v.id,
            impact: v.impact ?? 'minor',
            nodes: v.nodes.length,
            help: v.help,
          })),
        });
        const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
        expect(
          bad.map(
            (v) =>
              `${v.id} (${v.impact}) at ${role}${view}: ${v.nodes
                .map((n) => n.target.join(' '))
                .slice(0, 3)
                .join(' | ')}`,
          ),
        ).toEqual([]);
      };
      await scan('anonymous', '/signin');
      for (const [role, views] of Object.entries(VIEWS)) {
        await signInAs(page, role);
        for (const v of views) {
          await page.goto(`/#${v}`);
          await page.waitForTimeout(450);
          await expect(page.locator('main')).not.toBeEmpty();
          if (v === NEW_PLAN) await expect(page.locator('.agreement')).toBeVisible();
          await scan(role, v);
        }
        if (role === 'owner') {
          await page.goto('/#/plan/3');
          await page.getByRole('button', { name: 'Ask to move a due date' }).click();
          await expect(page.getByRole('dialog')).toBeVisible();
          await scan(role, '/plan/3 (dialog)');
          await page.keyboard.press('Escape');
          await page.goto('/#/plan/3');
          await page.locator('summary', { hasText: 'Pay by M-Pesa prompt' }).click();
          await page.getByLabel('Amount to pay').waitFor();
          await scan(role, '/plan/3 (pay form open)');
          await page.getByText('Versions of the schedule').click();
          await scan(role, '/plan/3 (versions open)');
          await openDemoDetails(page);
          await scan(role, '/plan/3 (demo details open)');
        }
        await page.getByRole('button', { name: 'Sign out' }).click();
        await expect(page.getByRole('heading', { name: 'Sign in to the demo' })).toBeVisible();
      }
    });
  }
}

test.afterAll(() => {
  mkdirSync('docs/evidence', { recursive: true });
  const all = results.flatMap((r) =>
    r.violations.map((v) => ({ ...v, where: `${r.role}${r.view} ${r.width}px ${r.scheme}` })),
  );
  writeFileSync(
    'docs/evidence/axe-results.json',
    JSON.stringify({ runs: results.length, violations: all }, null, 2),
  );
});
