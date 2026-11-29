import { ACCOUNTS } from '../../shared/accounts.ts';
import { all, get } from '../db/core.ts';
import type { Db } from '../db/core.ts';
import { accountNet, trialBalance } from './journal.ts';
import { creditBalance, feePositions, itemPositions, totalsOf, type PlanRow } from './plans.ts';

export interface BooksReport {
  ok: boolean;
  problems: string[];
  checks: number;
}

/**
 * Re-checks every invariant from the stored rows, independently of the code that wrote them:
 * the journal balances; each plan's receivable (or defaulted) balance equals what the plan still owes;
 * held credit equals the credits account; allocations never exceed payments; late fees are within both
 * caps; deposit plus instalments equal the total owed; receipt numbers have no gaps; a test payment has no
 * allocation or journal entry.
 */
export function verifyBooks(db: Db): BooksReport {
  const problems: string[] = [];
  let checks = 0;
  const check = (ok: boolean, message: string) => {
    checks += 1;
    if (!ok) problems.push(message);
  };

  const tb = trialBalance(db);
  check(
    tb.reduce((s, r) => s + r.debit, 0) === tb.reduce((s, r) => s + r.credit, 0),
    'The journal does not balance.',
  );

  const plans = all<PlanRow>(db, 'SELECT * FROM plans ORDER BY id');
  let creditTotal = 0;
  for (const plan of plans) {
    const items = itemPositions(db, plan.id);
    const fees = feePositions(db, plan.id);
    const credit = creditBalance(db, plan.id);
    creditTotal += credit;
    const t = totalsOf(plan, items, fees, credit);
    check(
      items.reduce((s, i) => s + i.amountKes, 0) === plan.total_owed_kes,
      `${plan.code}: deposit plus instalments differ from the total owed.`,
    );
    check(
      plan.total_owed_kes === plan.cash_price_kes + plan.plan_fee_kes,
      `${plan.code}: total owed is not cash price plus plan fee.`,
    );
    const receivable = accountNet(db, ACCOUNTS.receivable, plan.id);
    const defaulted = accountNet(db, ACCOUNTS.defaulted, plan.id);
    const expectReceivable = plan.status === 'defaulted' ? 0 : t.outstandingKes;
    const expectDefaulted = plan.status === 'defaulted' ? t.outstandingKes : 0;
    check(
      plan.status === 'cancelled'
        ? receivable === 0 && defaulted === 0
        : receivable === expectReceivable && defaulted === expectDefaulted,
      `${plan.code}: the journal says ${receivable + defaulted} is owed, the plan says ${t.outstandingKes}.`,
    );
    check(
      fees.reduce((s, f) => s + f.amountKes, 0) <= plan.late_fee_cap_total_kes,
      `${plan.code}: late fees exceed the total cap.`,
    );
    check(
      fees.every((f) => f.amountKes <= plan.late_fee_cap_instalment_kes),
      `${plan.code}: a late fee exceeds the per-instalment cap.`,
    );
    check(
      items.every((i) => i.paidKes + i.waivedKes <= i.amountKes) &&
        fees.every((f) => f.paidKes + f.waivedKes <= f.amountKes),
      `${plan.code}: something is allocated beyond what it owes.`,
    );
    check(credit >= 0, `${plan.code}: credit went negative.`);
  }
  check(
    -accountNet(db, ACCOUNTS.credits) === creditTotal,
    `The credits account (${-accountNet(db, ACCOUNTS.credits)}) differs from credit held on plans (${creditTotal}).`,
  );

  const over = get<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM payments p
      WHERE (SELECT COALESCE(SUM(amount_kes),0) FROM allocations WHERE payment_id = p.id) > p.amount_kes`,
  ) as { n: number };
  check(over.n === 0, 'A payment is allocated for more than it was.');

  for (const series of ['R', 'T']) {
    const row = get<{ n: number; max: number | null }>(
      db,
      'SELECT COUNT(*) AS n, MAX(no) AS max FROM receipts WHERE series = ?',
      series,
    ) as { n: number; max: number | null };
    check(row.n === (row.max ?? 0), `Receipt series ${series} has a gap.`);
  }
  const testTouch = get<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM payments p WHERE p.is_test = 1 AND
       (EXISTS (SELECT 1 FROM allocations a WHERE a.payment_id = p.id)
        OR EXISTS (SELECT 1 FROM journal_entries j WHERE j.ref_type = 'payment' AND j.ref_id = p.id))`,
  ) as { n: number };
  check(testTouch.n === 0, 'A sandbox test payment touched a balance.');
  return { ok: problems.length === 0, problems, checks };
}
