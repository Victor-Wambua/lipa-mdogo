import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { all, scalar } from '../server/db/core.ts';
import { DEFAULT_CONFIG } from '../server/config.ts';
import { verifyBooks } from '../server/domain/books.ts';
import { overview, listPlans } from '../server/domain/reports.ts';
import { DEMO_PIN_HASH } from '../server/seed/demoPinHash.ts';
import { DEMO_PIN, seedDemo } from '../server/seed/seed.ts';
import { verifySecret } from '../server/lib/crypto.ts';
import { startOfNairobiDay } from '../shared/time.ts';
import { ctxFor, fixedClock, openTestDb } from './helpers.ts';

const NOW = startOfNairobiDay('2026-11-28') + 11 * 3_600_000;

async function seeded() {
  const db = await openTestDb();
  await seedDemo(db, {
    now: NOW,
    config: { ...DEFAULT_CONFIG, phoneHashKey: 'seed-test-key' },
    pinHash: DEMO_PIN_HASH,
  });
  return db;
}

describe('demo seed', () => {
  it('the precomputed PIN hash still matches the published demo PIN', async () => {
    assert.ok(await verifySecret(DEMO_PIN, DEMO_PIN_HASH));
    assert.ok(!(await verifySecret('000000', DEMO_PIN_HASH)));
  });

  it('builds a book that passes every invariant check, using only the domain code', async () => {
    const db = await seeded();
    const report = verifyBooks(db);
    assert.deepEqual(report.problems, []);
    assert.ok(report.checks > 40);
  });

  it('fills every state and risk bucket the dashboard shows', async () => {
    const db = await seeded();
    const ctx = ctxFor(db, fixedClock('2026-11-28'));
    const o = overview(ctx);
    assert.equal(o.today, '2026-11-28');
    assert.ok(
      o.states.active >= 5 &&
        o.states.completed >= 2 &&
        o.states.defaulted === 1 &&
        o.states.rescheduled >= 1,
    );
    for (const b of ['1-7', '8-30', '30+'] as const)
      assert.ok(o.risk.buckets[b].plans >= 1, `bucket ${b} has a plan`);
    assert.ok(o.collected.monthKes > 0 && o.overdue.kes > 0 && o.dueThisWeek.kes > 0);
    assert.ok(o.collectionRatePercent > 50 && o.collectionRatePercent < 100);
    assert.equal(o.exceptionsOpen, 1);
  });

  it('is data about invented people only, with masked phones and nothing in the clear', async () => {
    const db = await seeded();
    const dump = JSON.stringify([
      all(db, 'SELECT * FROM customers'),
      all(db, 'SELECT * FROM plans'),
      all(db, 'SELECT * FROM audit_log'),
      all(db, 'SELECT * FROM payments'),
    ]);
    assert.ok(!/0700000\d{3}/.test(dump) && !/254700000\d{3}/.test(dump));
    assert.match(dump, /Demo/);
  });

  it('keeps one plan fully paid, one defaulted with a reason, one rescheduled with the old version kept', async () => {
    const db = await seeded();
    const ctx = ctxFor(db, fixedClock('2026-11-28'));
    const plans = listPlans(ctx);
    assert.ok(plans.some((p) => p.status === 'completed'));
    assert.equal(plans.filter((p) => p.status === 'defaulted').length, 1);
    assert.ok(
      scalar(db, 'SELECT COUNT(*) FROM plan_versions WHERE kind = ?', ['reschedule'], 0) >= 1,
    );
    assert.ok(scalar(db, 'SELECT COUNT(*) FROM fees', [], 0) >= 3);
  });

  it('gives the customer account an active plan with its deposit due today, so her guided path needs no counter step', async () => {
    const db = await seeded();
    const row = db
      .prepare(
        `SELECT p.id, p.status, p.code, c.name,
              (SELECT due_date FROM item_due_dates d JOIN schedule_items i ON i.id = d.item_id WHERE i.plan_id = p.id AND i.seq = 0) AS deposit_due,
              (SELECT COALESCE(SUM(a.amount_kes),0) FROM allocations a JOIN schedule_items i ON i.id = a.item_id WHERE i.plan_id = p.id) AS paid
         FROM plans p JOIN customers c ON c.id = p.customer_id JOIN users u ON u.customer_id = c.id
        WHERE u.username = 'amina' AND p.status = 'active'`,
      )
      .get() as { status: string; deposit_due: string; paid: number; name: string };
    assert.equal(row.name, 'Amina Demo');
    assert.equal(row.status, 'active');
    assert.equal(row.deposit_due, '2026-11-28');
    assert.equal(row.paid, 0);
  });
});
