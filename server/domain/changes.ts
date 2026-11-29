import { ACCOUNTS } from '../../shared/accounts.ts';
import { isMissed } from '../../shared/lateFee.ts';
import { planReschedule } from '../../shared/reschedule.ts';
import { settlementQuote } from '../../shared/settlement.ts';
import { isDate, nairobiDate } from '../../shared/time.ts';
import { all, get, insert, run, tx } from '../db/core.ts';
import { conflict, notFound, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { post } from './journal.ts';
import {
  feePositions,
  itemPositions,
  loadPlan,
  receivableAccount,
  toOpenFees,
  totalsOf,
  creditBalance,
} from './plans.ts';
import { assertPlan } from './scope.ts';

export interface ChangeRequestRow {
  id: number;
  plan_id: number;
  kind: 'reschedule' | 'early_settlement';
  item_id: number | null;
  requested_date: string | null;
  note: string;
  status: 'pending' | 'approved' | 'rejected' | 'done';
  decided_by: number | null;
  decided_at: number | null;
  decision_note: string;
  settle_pay_kes: number | null;
  settle_waive_kes: number | null;
  valid_on: string | null;
  created_at: number;
}

export interface NewRequest {
  planId: number;
  kind: 'reschedule' | 'early_settlement';
  itemId?: number;
  requestedDate?: string;
  note: string;
}

/** Anyone allowed to ask (attendant, owner, or the customer for their own plan) records a request. Only the owner decides. */
export function createRequest(ctx: Ctx, input: NewRequest): number {
  assertPlan(ctx, input.planId);
  return tx(ctx.db, () => {
    const plan = loadPlan(ctx.db, input.planId);
    if (plan.status !== 'active')
      throw conflict('Only a plan that is active can be changed.', 'plan_not_active');
    const pending = get(
      ctx.db,
      `SELECT id FROM change_requests WHERE plan_id = ? AND kind = ? AND status = 'pending'`,
      plan.id,
      input.kind,
    );
    if (pending)
      throw conflict('A request like this is already waiting for the owner.', 'request_pending');
    const today = nairobiDate(ctx.now());
    if (input.kind === 'reschedule') {
      if (!input.itemId || !input.requestedDate || !isDate(input.requestedDate))
        throw unprocessable('Choose the instalment and the new date.', 'requestedDate');
      const items = itemPositions(ctx.db, plan.id);
      const check = planReschedule(items, input.itemId, input.requestedDate, today);
      if (typeof check === 'string') throw unprocessable(check, 'requestedDate');
    }
    const id = insert(
      ctx.db,
      `INSERT INTO change_requests (plan_id, kind, item_id, requested_date, note, created_by, created_at) VALUES (?,?,?,?,?,?,?)`,
      plan.id,
      input.kind,
      input.kind === 'reschedule' ? (input.itemId as number) : null,
      input.kind === 'reschedule' ? (input.requestedDate as string) : null,
      input.note,
      ctx.actor.id,
      ctx.now(),
    );
    audit(ctx, 'request.create', 'change_request', id, { planId: plan.id, kind: input.kind });
    return id;
  });
}

export interface Decision {
  id: number;
  approve: boolean;
  note: string;
}

export interface DecisionResult {
  status: 'approved' | 'rejected';
  /** Set for an approved early settlement: the exact amount to pay today. */
  payKes?: number;
  waiveKes?: number;
  validOn?: string;
  /** Set for an approved reschedule: the new version number. */
  version?: number;
}

export function decideRequest(ctx: Ctx, d: Decision): DecisionResult {
  return tx(ctx.db, () => {
    const req = get<ChangeRequestRow>(ctx.db, 'SELECT * FROM change_requests WHERE id = ?', d.id);
    if (!req) throw notFound('We could not find that request.');
    if (req.status !== 'pending')
      throw conflict('That request has already been decided.', 'already_decided');
    const plan = loadPlan(ctx.db, req.plan_id);
    const today = nairobiDate(ctx.now());
    if (!d.approve) {
      run(
        ctx.db,
        `UPDATE change_requests SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ? AND status = 'pending'`,
        ctx.actor.id,
        ctx.now(),
        d.note,
        d.id,
      );
      audit(ctx, 'request.reject', 'change_request', d.id, { planId: plan.id });
      return { status: 'rejected' };
    }
    if (plan.status !== 'active')
      throw conflict(
        'That plan is no longer active, so the request cannot be approved.',
        'plan_not_active',
      );

    if (req.kind === 'reschedule') {
      const items = itemPositions(ctx.db, plan.id);
      const move = planReschedule(
        items,
        req.item_id as number,
        req.requested_date as string,
        today,
      );
      if (typeof move === 'string')
        throw unprocessable(
          `${move} The customer needs to ask again with a new date, or you can reject this request.`,
          'requestedDate',
        );
      const version =
        (get<{ v: number }>(
          ctx.db,
          'SELECT MAX(version) AS v FROM plan_versions WHERE plan_id = ?',
          plan.id,
        )?.v ?? 1) + 1;
      const versionId = insert(
        ctx.db,
        `INSERT INTO plan_versions (plan_id, version, kind, reason, request_id, approved_by, created_at) VALUES (?,?,?,?,?,?,?)`,
        plan.id,
        version,
        'reschedule',
        req.note || `Moved by ${move.shiftDays} days`,
        req.id,
        ctx.actor.id,
        ctx.now(),
      );
      for (const m of move.moves)
        run(
          ctx.db,
          'INSERT INTO item_due_dates (version_id, item_id, due_date) VALUES (?,?,?)',
          versionId,
          m.id,
          m.to,
        );
      run(
        ctx.db,
        `UPDATE change_requests SET status = 'done', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ? AND status = 'pending'`,
        ctx.actor.id,
        ctx.now(),
        d.note,
        d.id,
      );
      audit(ctx, 'plan.reschedule', 'plan', plan.id, {
        requestId: req.id,
        version,
        shiftDays: move.shiftDays,
        moved: move.moves.length,
      });
      return { status: 'approved', version };
    }

    const items = itemPositions(ctx.db, plan.id);
    const fees = feePositions(ctx.db, plan.id);
    const q = settlementQuote({
      today,
      fees: toOpenFees(fees),
      items: items.map((i) => ({
        dueDate: i.dueDate,
        outstandingKes: i.outstandingKes,
        feeKes: i.feeKes,
      })),
      waiveFutureFee: plan.waive_fee_on_settle === 1,
    });
    run(
      ctx.db,
      `UPDATE change_requests SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ?, settle_pay_kes = ?, settle_waive_kes = ?, valid_on = ? WHERE id = ? AND status = 'pending'`,
      ctx.actor.id,
      ctx.now(),
      d.note,
      q.payKes,
      q.waiveKes,
      today,
      d.id,
    );
    audit(ctx, 'request.approve_settlement', 'change_request', d.id, {
      planId: plan.id,
      payKes: q.payKes,
      waiveKes: q.waiveKes,
      validOn: today,
    });
    return { status: 'approved', payKes: q.payKes, waiveKes: q.waiveKes, validOn: today };
  });
}

export function listRequests(ctx: Ctx, planId?: number): ChangeRequestRow[] {
  if (planId !== undefined) assertPlan(ctx, planId);
  if (ctx.actor.role === 'customer')
    return all<ChangeRequestRow>(
      ctx.db,
      `SELECT r.* FROM change_requests r JOIN plans p ON p.id = r.plan_id WHERE p.customer_id = ? AND (? IS NULL OR r.plan_id = ?) ORDER BY r.id DESC LIMIT 50`,
      ctx.actor.customerId ?? -1,
      planId ?? null,
      planId ?? null,
    );
  return all<ChangeRequestRow>(
    ctx.db,
    `SELECT * FROM change_requests WHERE (? IS NULL OR plan_id = ?) ORDER BY (status = 'pending') DESC, id DESC LIMIT 100`,
    planId ?? null,
    planId ?? null,
  );
}

/** The owner marks a plan defaulted. Only a plan with an instalment past its grace days can be defaulted. */
export function defaultPlan(ctx: Ctx, planId: number, reason: string): void {
  tx(ctx.db, () => {
    const plan = loadPlan(ctx.db, planId);
    if (plan.status !== 'active')
      throw conflict('Only an active plan can be marked defaulted.', 'plan_not_active');
    const today = nairobiDate(ctx.now());
    const items = itemPositions(ctx.db, plan.id);
    const missed = items.some(
      (i) => i.outstandingKes > 0 && isMissed(i.dueDate, plan.grace_days, today),
    );
    if (!missed)
      throw conflict(
        'No instalment is past its grace days, so this plan is not in default. Nothing was changed.',
        'not_in_default',
      );
    const totals = totalsOf(
      plan,
      items,
      feePositions(ctx.db, plan.id),
      creditBalance(ctx.db, plan.id),
    );
    run(
      ctx.db,
      `UPDATE plans SET status = 'defaulted', status_reason = ?, status_at = ? WHERE id = ?`,
      reason,
      ctx.now(),
      plan.id,
    );
    if (totals.outstandingKes > 0)
      post(ctx, {
        kind: 'defaulted',
        refType: 'plan',
        refId: plan.id,
        memo: `Plan ${plan.code} marked defaulted`,
        lines: [
          {
            account: ACCOUNTS.defaulted,
            side: 'D',
            amount: totals.outstandingKes,
            planId: plan.id,
          },
          {
            account: ACCOUNTS.receivable,
            side: 'C',
            amount: totals.outstandingKes,
            planId: plan.id,
          },
        ],
      });
    audit(ctx, 'plan.default', 'plan', plan.id, {
      reason,
      outstandingKes: totals.outstandingKes,
    });
  });
}

/** Cancel a plan that has had no real money against it (for example the customer never paid the deposit). */
export function cancelPlan(ctx: Ctx, planId: number, reason: string): void {
  tx(ctx.db, () => {
    const plan = loadPlan(ctx.db, planId);
    if (plan.status !== 'active')
      throw conflict('Only an active plan can be cancelled.', 'plan_not_active');
    const used = get<{ n: number }>(
      ctx.db,
      `SELECT (SELECT COUNT(*) FROM payments WHERE plan_id = ? AND is_test = 0) + (SELECT COUNT(*) FROM fees WHERE plan_id = ?) AS n`,
      plan.id,
      plan.id,
    ) as { n: number };
    if (used.n > 0)
      throw conflict(
        'This plan has payments or late fees against it, so it cannot be cancelled. Settle it or mark it defaulted instead.',
        'has_activity',
      );
    run(
      ctx.db,
      `UPDATE plans SET status = 'cancelled', status_reason = ?, status_at = ? WHERE id = ?`,
      reason,
      ctx.now(),
      plan.id,
    );
    post(ctx, {
      kind: 'plan_cancelled',
      refType: 'plan',
      refId: plan.id,
      memo: `Plan ${plan.code} cancelled`,
      lines: [
        { account: ACCOUNTS.sales, side: 'D', amount: plan.cash_price_kes, planId: plan.id },
        ...(plan.plan_fee_kes > 0
          ? [
              {
                account: ACCOUNTS.planFees,
                side: 'D' as const,
                amount: plan.plan_fee_kes,
                planId: plan.id,
              },
            ]
          : []),
        {
          account: receivableAccount(plan),
          side: 'C',
          amount: plan.total_owed_kes,
          planId: plan.id,
        },
      ],
    });
    audit(ctx, 'plan.cancel', 'plan', plan.id, { reason });
  });
}
