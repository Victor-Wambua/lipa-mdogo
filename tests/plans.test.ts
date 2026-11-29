import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { all, get, run, scalar } from '../server/db/core.ts';
import type { Db } from '../server/db/core.ts';
import { recordPayment } from '../server/domain/ledger.ts';
import {
  creditBalance,
  feePositions,
  itemPositions,
  loadPlan,
  quotePlan,
  createPlan,
  totalsOf,
  releaseOf,
} from '../server/domain/plans.ts';
import { verifyBooks } from '../server/domain/books.ts';
import { runDay } from '../server/domain/day.ts';
import { makePlan, openTestDb, ref, seedWorld, PHONE_KEY, PHONE, type World } from './helpers.ts';

let db: Db;
let w: World;
beforeEach(async () => {
  db = await openTestDb();
  w = await seedWorld(db);
});

const position = (planId: number) => {
  const plan = loadPlan(db, planId);
  const items = itemPositions(db, planId);
  const fees = feePositions(db, planId);
  return { plan, items, fees, totals: totalsOf(plan, items, fees, creditBalance(db, planId)) };
};
const pay = (planId: number, amountKes: number) =>
  recordPayment(w.ctx, { planId, amountKes, method: 'mpesa_prompt', sourceRef: ref() });

describe('creating a plan at the counter', () => {
  it('shows total, deposit, each instalment and every due date before anything is agreed', async () => {
    const q = await quotePlan(w.ctx, {
      customerId: w.customerId,
      productId: w.productId,
      templateId: w.templateId,
    });
    assert.equal(q.totalKes, 18_600);
    assert.equal(q.depositKes, 3_600);
    assert.equal(q.totalCostOfCreditKes, 600);
    assert.deepEqual(
      q.schedule.map((l) => l.amountKes),
      [3_600, 2_500, 2_500, 2_500, 2_500, 2_500, 2_500],
    );
    assert.equal(q.schedule[1]!.dueDate, '2026-12-05');
    assert.match(q.agreement.text, /Extra cost of paying in instalments: KES 600\./);
    assert.match(q.agreement.text, /never earns another late fee/);
    assert.equal(q.summaryHash.length, 64);
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM plans', [], 0), 0);
  });

  it('stores the agreed plan, version 1, the schedule and a balanced journal entry', async () => {
    const { planId, code } = await makePlan(w);
    assert.equal(code, 'P0001');
    const { plan, items, totals } = position(planId);
    assert.equal(plan.total_owed_kes, 18_600);
    assert.equal(items.length, 7);
    assert.equal(totals.outstandingKes, 18_600);
    assert.equal(
      scalar(db, 'SELECT COUNT(*) FROM plan_versions WHERE plan_id = ?', [planId], 0),
      1,
    );
    assert.ok(verifyBooks(db).ok);
    assert.equal(
      scalar(db, `SELECT COUNT(*) FROM audit_log WHERE action = 'plan.create'`, [], 0),
      1,
    );
  });

  it('refuses when the terms changed after the quote (the hash no longer matches), creating nothing', async () => {
    const q = await quotePlan(w.ctx, {
      customerId: w.customerId,
      productId: w.productId,
      templateId: w.templateId,
    });
    run(db, 'UPDATE products SET cash_price_kes = 17_000 WHERE id = ?', w.productId);
    await assert.rejects(
      createPlan(w.ctx, PHONE_KEY, {
        customerId: w.customerId,
        productId: w.productId,
        templateId: w.templateId,
        summaryHash: q.summaryHash,
        confirmPhone: PHONE,
      }),
      { code: 'terms_changed' },
    );
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM plans', [], 0), 0);
  });

  it('refuses a wrong or malformed confirmation phone number', async () => {
    const q = await quotePlan(w.ctx, {
      customerId: w.customerId,
      productId: w.productId,
      templateId: w.templateId,
    });
    const base = {
      customerId: w.customerId,
      productId: w.productId,
      templateId: w.templateId,
      summaryHash: q.summaryHash,
    };
    await assert.rejects(createPlan(w.ctx, PHONE_KEY, { ...base, confirmPhone: '0700000999' }), {
      code: 'phone_mismatch',
    });
    await assert.rejects(createPlan(w.ctx, PHONE_KEY, { ...base, confirmPhone: 'abc' }), {
      field: 'confirmPhone',
    });
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM plans', [], 0), 0);
  });

  it('refuses a second plan for the same customer and product moments later', async () => {
    await makePlan(w);
    await assert.rejects(makePlan(w), { code: 'possible_duplicate' });
  });

  it('refuses a duplicate customer phone number and names the existing customer', async () => {
    const { createCustomer } = await import('../server/domain/setup.ts');
    await assert.rejects(
      createCustomer(w.ctx, PHONE_KEY, { name: 'Someone Else', phone: '+254700000101' }),
      (e: Error & { code?: string }) => {
        assert.equal(e.code, 'duplicate_phone');
        assert.match(e.message, /Test Customer/);
        return true;
      },
    );
  });

  it('never stores the phone number in the clear', async () => {
    await makePlan(w);
    const dump = JSON.stringify([
      all(db, 'SELECT * FROM customers'),
      all(db, 'SELECT * FROM plans'),
      all(db, 'SELECT * FROM audit_log'),
    ]);
    assert.ok(!dump.includes('0700000101') && !dump.includes('254700000101'));
    assert.match(dump, /2547\*\*\*\*101/);
  });
});

describe('append-only and frozen rows are enforced by the database', () => {
  it('refuses to edit or delete the agreed terms, receipts, allocations, fees, journal and audit', async () => {
    const { planId } = await makePlan(w);
    pay(planId, 3_600);
    assert.throws(
      () => run(db, 'UPDATE plans SET cash_price_kes = 1 WHERE id = ?', planId),
      /never edited/,
    );
    assert.throws(
      () => run(db, 'UPDATE plans SET total_owed_kes = 1 WHERE id = ?', planId),
      /never edited|CHECK/,
    );
    assert.throws(() => run(db, 'DELETE FROM plans WHERE id = ?', planId), /never deleted/);
    for (const t of [
      'schedule_items',
      'item_due_dates',
      'plan_versions',
      'payments',
      'receipts',
      'allocations',
      'journal_entries',
      'journal_lines',
      'audit_log',
    ]) {
      assert.throws(
        () => run(db, `UPDATE ${t} SET rowid = rowid + 100`),
        /append-only/,
        `${t} update`,
      );
      assert.throws(() => run(db, `DELETE FROM ${t}`), /append-only/, `${t} delete`);
    }
    run(db, `UPDATE plans SET status_reason = 'ok' WHERE id = ?`, planId);
  });
});

describe('payments and the allocation rule, end to end', () => {
  it('the deposit is paid, the receipt is numbered, the journal balances, half release follows', async () => {
    const { planId } = await makePlan(w);
    const r = pay(planId, 3_600);
    assert.equal(r.receiptNo, 'R-000001');
    assert.equal(position(planId).items[0]!.outstandingKes, 0);
    assert.equal(position(planId).totals.outstandingKes, 15_000);
    assert.equal(releaseOf(position(planId).plan, position(planId).items), 'held');
    assert.ok(verifyBooks(db).ok);
  });

  it('is idempotent by source reference and by M-Pesa receipt', async () => {
    const { planId } = await makePlan(w);
    const a = recordPayment(w.ctx, {
      planId,
      amountKes: 1_000,
      method: 'mpesa_prompt',
      sourceRef: 'gw:x:1',
      mpesaReceipt: 'SIM0000001',
    });
    const b = recordPayment(w.ctx, {
      planId,
      amountKes: 1_000,
      method: 'mpesa_prompt',
      sourceRef: 'gw:x:1',
      mpesaReceipt: 'SIM0000001',
    });
    const c = recordPayment(w.ctx, {
      planId,
      amountKes: 1_000,
      method: 'mpesa_prompt',
      sourceRef: 'gw:x:2',
      mpesaReceipt: 'SIM0000001',
    });
    assert.equal(a.replayed, false);
    assert.equal(b.replayed, true);
    assert.equal(c.replayed, true);
    assert.equal(a.paymentId, b.paymentId);
    assert.equal(a.paymentId, c.paymentId);
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM payments', [], 0), 1);
    assert.equal(position(planId).totals.paidKes, 1_000);
  });

  it('a payment that covers a late fee only leaves the instalment untouched', async () => {
    const { planId } = await makePlan(w);
    pay(planId, 3_600);
    w.ctx.clock.set('2026-12-09'); // instalment 1 due 5 Dec, grace to 7 Dec
    runDay(w.ctx);
    assert.equal(position(planId).fees.length, 1);
    const before = position(planId).items[1]!.outstandingKes;
    pay(planId, 100);
    const p = position(planId);
    assert.equal(p.fees[0]!.outstandingKes, 0);
    assert.equal(p.items[1]!.outstandingKes, before);
    assert.ok(verifyBooks(db).ok);
  });

  it('an overpayment reduces the final instalments (reduce_final) and stays inside the plan', async () => {
    const { planId } = await makePlan(w);
    pay(planId, 3_600 + 2_500 + 3_000);
    const p = position(planId);
    assert.equal(
      p.items[1]!.outstandingKes,
      2_500,
      'only the deposit is due, so the excess goes to the end',
    );
    assert.equal(p.items[6]!.outstandingKes, 0);
    assert.equal(p.items[5]!.outstandingKes, 0);
    assert.equal(p.items[4]!.outstandingKes, 2_000);
    assert.equal(p.totals.creditKes, 0);
    assert.ok(verifyBooks(db).ok);
  });

  it('credit mode holds the excess as a visible credit and applies it when the instalment falls due', async () => {
    db = await openTestDb();
    w = await seedWorld(db, { excess: 'credit' });
    const { planId } = await makePlan(w);
    pay(planId, 3_600 + 1_000);
    assert.equal(position(planId).totals.creditKes, 1_000);
    assert.equal(position(planId).items[1]!.outstandingKes, 2_500);
    assert.ok(verifyBooks(db).ok);
    w.ctx.clock.set('2026-12-05');
    const day = runDay(w.ctx);
    assert.equal(day.creditAppliedKes, 1_000);
    const p = position(planId);
    assert.equal(p.items[1]!.outstandingKes, 1_500);
    assert.equal(p.totals.creditKes, 0);
    assert.ok(verifyBooks(db).ok);
  });

  it('a sandbox test payment gets a T receipt and touches no balance, journal or allocation', async () => {
    const { planId } = await makePlan(w);
    const before = position(planId).totals;
    const r = recordPayment(w.ctx, {
      planId,
      amountKes: 1,
      method: 'sandbox_test',
      sourceRef: 'gw:sandbox:1',
    });
    assert.equal(r.receiptNo, 'T-000001');
    assert.equal(r.isTest, true);
    assert.deepEqual(position(planId).totals, before);
    assert.equal(
      scalar(db, `SELECT COUNT(*) FROM journal_entries WHERE kind = 'payment'`, [], 0),
      0,
    );
    const real = pay(planId, 500);
    assert.equal(real.receiptNo, 'R-000001', 'real receipts are numbered apart from test receipts');
    assert.ok(verifyBooks(db).ok);
  });

  it('a payment after the plan is complete is held as a credit and raises an exception for the owner', async () => {
    const { planId } = await makePlan(w);
    pay(planId, 18_600);
    assert.equal(loadPlan(db, planId).status, 'completed');
    const late = recordPayment(w.ctx, {
      planId,
      amountKes: 2_500,
      method: 'mpesa_prompt',
      sourceRef: 'gw:late:1',
      mpesaReceipt: 'SIMLATE001',
    });
    assert.equal(late.creditKes, 2_500);
    assert.equal(position(planId).totals.creditKes, 2_500);
    const ex = get<{ kind: string; status: string; amount_kes: number }>(
      db,
      'SELECT kind, status, amount_kes FROM exceptions',
    );
    assert.deepEqual({ ...ex }, { kind: 'credit_held', status: 'open', amount_kes: 2_500 });
    assert.ok(verifyBooks(db).ok);
  });

  it('the allocation triggers refuse a hand-written over-allocation', async () => {
    const { planId } = await makePlan(w);
    const r = pay(planId, 1_000);
    const item = position(planId).items[1]!;
    assert.throws(
      () =>
        run(
          db,
          'INSERT INTO allocations (payment_id, item_id, amount_kes, created_at) VALUES (?,?,?,0)',
          r.paymentId,
          item.id,
          1,
        ),
      /exceed the payment/,
    );
    const r2 = pay(planId, 5_000);
    assert.throws(
      () =>
        run(
          db,
          'INSERT INTO allocations (payment_id, item_id, amount_kes, created_at) VALUES (?,?,?,0)',
          r2.paymentId,
          position(planId).items[0]!.id,
          4_000,
        ),
      /exceed the instalment|exceed the payment/,
    );
  });
});
