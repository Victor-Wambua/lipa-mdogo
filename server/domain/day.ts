import { addDays, nairobiDate, startOfNairobiDay, formatDate } from '../../shared/time.ts';
import { ACCOUNTS } from '../../shared/accounts.ts';
import { feeFor, isMissed, lastOnTimeDay } from '../../shared/lateFee.ts';
import { daysLate } from '../../shared/risk.ts';
import { DEFAULT_REMINDER, renderReminder, type ReminderKind } from '../../shared/reminders.ts';
import { all, get, insert, tx } from '../db/core.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { applyCredit } from './ledger.ts';
import { post } from './journal.ts';
import { feePositions, itemPositions, receivableAccount, ruleOf, type PlanRow } from './plans.ts';

export interface DayResult {
  date: string;
  alreadyRun: boolean;
  feesAssessed: number;
  feesTotalKes: number;
  creditAppliedKes: number;
  remindersDrafted: number;
}

const DUE_SOON_DAYS = 3;

export function reminderTemplate(ctx: Ctx, kind: ReminderKind): string {
  return (
    get<{ value: string }>(ctx.db, 'SELECT value FROM settings WHERE key = ?', `reminder_${kind}`)
      ?.value ?? DEFAULT_REMINDER[kind]
  );
}

/** What was still owed on an instalment at an instant: allocations and waivers made before it. */
function outstandingAt(ctx: Ctx, itemId: number, amountKes: number, cutoffMs: number): number {
  const paid = get<{ s: number }>(
    ctx.db,
    'SELECT COALESCE(SUM(amount_kes),0) AS s FROM allocations WHERE item_id = ? AND created_at < ?',
    itemId,
    cutoffMs,
  ) as { s: number };
  const waived = get<{ s: number }>(
    ctx.db,
    'SELECT COALESCE(SUM(amount_kes),0) AS s FROM waivers WHERE item_id = ? AND created_at < ?',
    itemId,
    cutoffMs,
  ) as { s: number };
  return amountKes - paid.s - waived.s;
}

/**
 * The day-end job. Idempotent per Nairobi date: a second call the same day does nothing. It
 * (1) charges a late fee on every instalment that was unpaid at 00:00 Nairobi after its last grace day,
 *     once per instalment, in due-date order, within both caps;
 * (2) applies held credit to what has fallen due;
 * (3) drafts the "would be sent" reminders.
 * The fee depends on the position at the cut-off, not on when the job runs, so a late run charges the same.
 */
export function runDay(ctx: Ctx): DayResult {
  return tx(ctx.db, () => {
    const today = nairobiDate(ctx.now());
    if (get(ctx.db, 'SELECT date FROM days WHERE date = ?', today))
      return {
        date: today,
        alreadyRun: true,
        feesAssessed: 0,
        feesTotalKes: 0,
        creditAppliedKes: 0,
        remindersDrafted: 0,
      };
    let feesAssessed = 0;
    let feesTotalKes = 0;
    const plans = all<PlanRow>(
      ctx.db,
      `SELECT * FROM plans WHERE status IN ('active','defaulted') ORDER BY id`,
    );

    for (const plan of plans.filter((p) => p.status === 'active')) {
      const rule = ruleOf(plan);
      if (rule.flatKes <= 0) continue;
      const have = new Set(feePositions(ctx.db, plan.id).map((f) => f.itemId));
      let soFar = feePositions(ctx.db, plan.id).reduce((s, f) => s + f.amountKes, 0);
      const due = itemPositions(ctx.db, plan.id)
        .filter(
          (i) =>
            i.kind === 'instalment' &&
            !have.has(i.id) &&
            isMissed(i.dueDate, rule.graceDays, today),
        )
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.seq - b.seq);
      for (const i of due) {
        const assessedOn = addDays(lastOnTimeDay(i.dueDate, rule.graceDays), 1);
        if (outstandingAt(ctx, i.id, i.amountKes, startOfNairobiDay(assessedOn)) <= 0) continue;
        const fee = feeFor(rule, soFar);
        if (fee <= 0) continue;
        const feeId = insert(
          ctx.db,
          'INSERT INTO fees (plan_id, item_id, amount_kes, assessed_on, created_at) VALUES (?,?,?,?,?)',
          plan.id,
          i.id,
          fee,
          assessedOn,
          ctx.now(),
        );
        post(ctx, {
          kind: 'late_fee',
          refType: 'fee',
          refId: feeId,
          memo: `Late fee on ${plan.code}, instalment ${i.seq}`,
          lines: [
            { account: receivableAccount(plan), side: 'D', amount: fee, planId: plan.id },
            { account: ACCOUNTS.lateFees, side: 'C', amount: fee, planId: plan.id },
          ],
        });
        audit(ctx, 'fee.assess', 'fee', feeId, {
          planId: plan.id,
          instalment: i.seq,
          amountKes: fee,
          assessedOn,
        });
        soFar += fee;
        feesAssessed += 1;
        feesTotalKes += fee;
      }
    }

    let creditAppliedKes = 0;
    for (const plan of plans) creditAppliedKes += applyCredit(ctx, plan.id);

    const remindersDrafted = draftReminders(ctx, today);
    insert(
      ctx.db,
      `INSERT INTO days (date, ran_at, fees_count, fees_total_kes, credit_applied_kes, reminders_count) VALUES (?,?,?,?,?,?)`,
      today,
      ctx.now(),
      feesAssessed,
      feesTotalKes,
      creditAppliedKes,
      remindersDrafted,
    );
    audit(ctx, 'day.run', 'day', today, {
      feesAssessed,
      feesTotalKes,
      creditAppliedKes,
      remindersDrafted,
    });
    return {
      date: today,
      alreadyRun: false,
      feesAssessed,
      feesTotalKes,
      creditAppliedKes,
      remindersDrafted,
    };
  });
}

/** Drafts only. One "due soon" per instalment due in the next three days; one "overdue" per plan, for its oldest late instalment. */
function draftReminders(ctx: Ctx, today: string): number {
  let count = 0;
  const plans = all<PlanRow & { customer_name: string }>(
    ctx.db,
    `SELECT p.*, c.name AS customer_name FROM plans p JOIN customers c ON c.id = p.customer_id WHERE p.status = 'active' ORDER BY p.id`,
  );
  const draft = (
    plan: PlanRow & { customer_name: string },
    itemId: number,
    kind: ReminderKind,
    body: string,
  ) => {
    ctx.db
      .prepare(
        'INSERT OR IGNORE INTO reminders (plan_id, item_id, kind, drafted_on, body) VALUES (?,?,?,?,?)',
      )
      .run(plan.id, itemId, kind, today, body);
    count += 1;
  };
  for (const plan of plans) {
    const items = itemPositions(ctx.db, plan.id).filter((i) => i.outstandingKes > 0);
    const first = plan.customer_name.split(' ')[0] ?? plan.customer_name;
    const label = (seq: number) => (seq === 0 ? 'your deposit' : `instalment ${seq}`);
    const overdue = items
      .filter((i) => i.dueDate < today)
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    const oldest = overdue[0];
    if (oldest) {
      draft(
        plan,
        oldest.id,
        'overdue',
        renderReminder(reminderTemplate(ctx, 'overdue'), {
          name: first,
          amount: overdue.reduce((s, i) => s + i.outstandingKes, 0).toLocaleString('en-KE'),
          item: plan.product_name,
          plan: plan.code,
          due: formatDate(oldest.dueDate),
          days: String(daysLate(oldest.dueDate, today)),
        }),
      );
    }
    for (const i of items.filter(
      (x) => x.dueDate >= today && x.dueDate <= addDays(today, DUE_SOON_DAYS),
    ))
      draft(
        plan,
        i.id,
        'due_soon',
        renderReminder(reminderTemplate(ctx, 'due_soon'), {
          name: first,
          amount: i.outstandingKes.toLocaleString('en-KE'),
          item: `${plan.product_name}, ${label(i.seq)}`,
          plan: plan.code,
          due: formatDate(i.dueDate),
          days: '0',
        }),
      );
  }
  return count;
}
