import { allocate, type AllocationLine } from '../../shared/allocation.ts';
import { ACCOUNTS } from '../../shared/accounts.ts';
import { settlementQuote } from '../../shared/settlement.ts';
import { nairobiDate } from '../../shared/time.ts';
import { all, get, insert, run, tx } from '../db/core.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { post } from './journal.ts';
import {
  creditBalance,
  feePositions,
  itemPositions,
  loadPlan,
  receivableAccount,
  refreshStatus,
  toOpenFees,
  toOpenItems,
  type PlanRow,
} from './plans.ts';
import { conflict, notFound } from '../lib/errors.ts';

export type PaymentMethod = 'mpesa_prompt' | 'sandbox_test';

export interface RecordInput {
  planId: number;
  amountKes: number;
  method: PaymentMethod;
  /** Unique per real-world payment: the same value never records twice. */
  sourceRef: string;
  mpesaReceipt?: string | null;
  payerMasked?: string | null;
  note?: string;
}

export interface RecordResult {
  paymentId: number;
  receiptNo: string;
  replayed: boolean;
  isTest: boolean;
  allocations: AllocationLine[];
  creditKes: number;
  waivedKes: number;
  completed: boolean;
}

export const receiptLabel = (series: string, no: number): string =>
  `${series}-${String(no).padStart(6, '0')}`;

function existingResult(ctx: Ctx, paymentId: number): RecordResult {
  const p = get<{ is_test: number; amount_kes: number }>(
    ctx.db,
    'SELECT is_test, amount_kes FROM payments WHERE id = ?',
    paymentId,
  ) as { is_test: number; amount_kes: number };
  const r = get<{ series: string; no: number }>(
    ctx.db,
    'SELECT series, no FROM receipts WHERE payment_id = ?',
    paymentId,
  ) as { series: string; no: number };
  const lines = all<{ item_id: number | null; fee_id: number | null; amount_kes: number }>(
    ctx.db,
    'SELECT item_id, fee_id, amount_kes FROM allocations WHERE payment_id = ?',
    paymentId,
  );
  const allocated = lines.reduce((s, l) => s + l.amount_kes, 0);
  return {
    paymentId,
    receiptNo: receiptLabel(r.series, r.no),
    replayed: true,
    isTest: p.is_test === 1,
    allocations: lines.map((l) => ({
      target: l.fee_id === null ? 'item' : 'fee',
      id: (l.fee_id ?? l.item_id) as number,
      amountKes: l.amount_kes,
    })),
    creditKes: p.is_test === 1 ? 0 : p.amount_kes - allocated,
    waivedKes: 0,
    completed: false,
  };
}

/**
 * Record money that the gateway has confirmed. Idempotent: the same `sourceRef` (or the same M-Pesa
 * receipt) returns the first result and changes nothing. A sandbox test payment gets its own receipt series
 * and never touches a balance or the journal. Everything below happens in one transaction.
 */
export function recordPayment(ctx: Ctx, input: RecordInput): RecordResult {
  return tx(ctx.db, () => {
    const byRef = get<{ id: number }>(
      ctx.db,
      'SELECT id FROM payments WHERE source_ref = ?',
      input.sourceRef,
    );
    if (byRef) return existingResult(ctx, byRef.id);
    if (input.mpesaReceipt && input.method !== 'sandbox_test') {
      const byReceipt = get<{ id: number }>(
        ctx.db,
        'SELECT id FROM payments WHERE mpesa_receipt = ? AND is_test = 0',
        input.mpesaReceipt,
      );
      if (byReceipt) return existingResult(ctx, byReceipt.id);
    }
    const plan = loadPlan(ctx.db, input.planId);
    const now = ctx.now();
    const today = nairobiDate(now);
    const isTest = input.method === 'sandbox_test';
    const paymentId = insert(
      ctx.db,
      `INSERT INTO payments (plan_id, amount_kes, method, is_test, source_ref, mpesa_receipt, payer_masked, received_at, recorded_by, note)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      plan.id,
      input.amountKes,
      input.method,
      isTest ? 1 : 0,
      input.sourceRef,
      input.mpesaReceipt ?? null,
      input.payerMasked ?? null,
      now,
      ctx.actor.id,
      input.note ?? '',
    );
    const series = isTest ? 'T' : 'R';
    const no =
      (get<{ n: number | null }>(
        ctx.db,
        'SELECT MAX(no) AS n FROM receipts WHERE series = ?',
        series,
      )?.n ?? 0) + 1;
    insert(
      ctx.db,
      `INSERT INTO receipts (series, no, plan_id, payment_id, amount_kes, issued_at) VALUES (?,?,?,?,?,?)`,
      series,
      no,
      plan.id,
      paymentId,
      input.amountKes,
      now,
    );
    const receiptNo = receiptLabel(series, no);
    audit(ctx, isTest ? 'payment.test' : 'payment.record', 'payment', paymentId, {
      planId: plan.id,
      amountKes: input.amountKes,
      receipt: receiptNo,
    });
    if (isTest)
      return {
        paymentId,
        receiptNo,
        replayed: false,
        isTest,
        allocations: [],
        creditKes: 0,
        waivedKes: 0,
        completed: false,
      };

    const account = () => receivableAccount(loadPlan(ctx.db, plan.id));
    let waivedKes = 0;
    if (plan.status === 'active' || plan.status === 'defaulted')
      waivedKes = applySettlementWaiver(ctx, plan, input.amountKes, today);

    const live = plan.status !== 'cancelled' && plan.status !== 'completed';
    const items = itemPositions(ctx.db, plan.id);
    const fees = feePositions(ctx.db, plan.id);
    const result = allocate({
      paymentKes: input.amountKes,
      today,
      fees: live ? toOpenFees(fees) : [],
      items: live ? toOpenItems(items) : [],
      excess: plan.excess_mode,
    });
    for (const a of result.allocations)
      insert(
        ctx.db,
        `INSERT INTO allocations (payment_id, item_id, fee_id, amount_kes, created_at) VALUES (?,?,?,?,?)`,
        paymentId,
        a.target === 'item' ? a.id : null,
        a.target === 'fee' ? a.id : null,
        a.amountKes,
        now,
      );
    if (result.creditKes > 0)
      insert(
        ctx.db,
        `INSERT INTO credits (plan_id, payment_id, kind, amount_kes, created_at) VALUES (?,?,?,?,?)`,
        plan.id,
        paymentId,
        'held',
        result.creditKes,
        now,
      );
    const allocated = input.amountKes - result.creditKes;
    post(ctx, {
      kind: 'payment',
      refType: 'payment',
      refId: paymentId,
      memo: `Receipt ${receiptNo}`,
      lines: [
        { account: ACCOUNTS.cash, side: 'D', amount: input.amountKes, planId: plan.id },
        ...(allocated > 0
          ? [{ account: account(), side: 'C' as const, amount: allocated, planId: plan.id }]
          : []),
        ...(result.creditKes > 0
          ? [
              {
                account: ACCOUNTS.credits,
                side: 'C' as const,
                amount: result.creditKes,
                planId: plan.id,
              },
            ]
          : []),
      ],
    });
    const completed = refreshStatus(ctx, plan.id);
    const after = loadPlan(ctx.db, plan.id);
    const nothingOwed = after.status === 'completed' || after.status === 'cancelled';
    if (result.creditKes > 0 && nothingOwed)
      raiseCreditException(ctx, plan, paymentId, input, result.creditKes);
    return {
      paymentId,
      receiptNo,
      replayed: false,
      isTest,
      allocations: result.allocations,
      creditKes: result.creditKes,
      waivedKes,
      completed,
    };
  });
}

function raiseCreditException(
  ctx: Ctx,
  plan: PlanRow,
  paymentId: number,
  input: RecordInput,
  creditKes: number,
): void {
  insert(
    ctx.db,
    `INSERT INTO exceptions (kind, plan_id, source_ref, mpesa_receipt, amount_kes, raised_at, phone_masked, details, payment_id)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    'credit_held',
    plan.id,
    `credit:${input.sourceRef}`,
    input.mpesaReceipt ?? null,
    creditKes,
    ctx.now(),
    input.payerMasked ?? null,
    `A payment arrived when nothing was owed on ${plan.code}, so ${creditKes.toLocaleString('en-KE')} shillings are held as a credit.`,
    paymentId,
  );
  audit(ctx, 'exception.credit_held', 'plan', plan.id, { creditKes, paymentId });
}

/**
 * When the owner has approved an early settlement for today and this payment covers the quoted amount,
 * the plan fee on instalments not yet due is waived first, in this same transaction. Returns the amount waived.
 */
function applySettlementWaiver(ctx: Ctx, plan: PlanRow, paidKes: number, today: string): number {
  const req = get<{ id: number }>(
    ctx.db,
    `SELECT id FROM change_requests WHERE plan_id = ? AND kind = 'early_settlement' AND status = 'approved' AND valid_on = ?`,
    plan.id,
    today,
  );
  if (!req || plan.waive_fee_on_settle !== 1) return 0;
  const items = itemPositions(ctx.db, plan.id);
  const fees = feePositions(ctx.db, plan.id);
  const quote = settlementQuote({
    today,
    fees: toOpenFees(fees),
    items: items.map((i) => ({
      dueDate: i.dueDate,
      outstandingKes: i.outstandingKes,
      feeKes: i.feeKes,
    })),
    waiveFutureFee: true,
  });
  if (paidKes < quote.payKes) return 0;
  let waived = 0;
  items.forEach((i, idx) => {
    const amount = quote.waivedPerItem[idx] ?? 0;
    if (amount <= 0) return;
    insert(
      ctx.db,
      `INSERT INTO waivers (plan_id, kind, item_id, amount_kes, reason, request_id, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)`,
      plan.id,
      'plan_fee',
      i.id,
      amount,
      'Plan fee not charged on early settlement',
      req.id,
      ctx.actor.id,
      ctx.now(),
    );
    waived += amount;
  });
  if (waived > 0) {
    post(ctx, {
      kind: 'waiver',
      refType: 'change_request',
      refId: req.id,
      memo: `Early settlement of ${plan.code}`,
      lines: [
        { account: ACCOUNTS.waivers, side: 'D', amount: waived, planId: plan.id },
        { account: receivableAccount(plan), side: 'C', amount: waived, planId: plan.id },
      ],
    });
    audit(ctx, 'plan.waive_fee', 'plan', plan.id, { amountKes: waived, requestId: req.id });
  }
  run(
    ctx.db,
    `UPDATE change_requests SET status = 'done' WHERE id = ? AND status = 'approved'`,
    req.id,
  );
  return waived;
}

/**
 * Apply money held as credit to what has fallen due (late fees first, then the oldest instalment), oldest
 * payment first. Called by the day job. Returns the amount applied.
 */
export function applyCredit(ctx: Ctx, planId: number): number {
  return tx(ctx.db, () => {
    const plan = loadPlan(ctx.db, planId);
    if (plan.status !== 'active' && plan.status !== 'defaulted') return 0;
    if (creditBalance(ctx.db, planId) <= 0) return 0;
    const now = ctx.now();
    const today = nairobiDate(now);
    const payments = all<{ id: number; left: number }>(
      ctx.db,
      `SELECT p.id,
              p.amount_kes
                - COALESCE((SELECT SUM(amount_kes) FROM allocations WHERE payment_id = p.id), 0)
                - COALESCE((SELECT SUM(amount_kes) FROM credits WHERE payment_id = p.id AND kind = 'refunded'), 0) AS left
         FROM payments p WHERE p.plan_id = ? AND p.is_test = 0 ORDER BY p.received_at, p.id`,
      planId,
    ).filter((p) => p.left > 0);
    let appliedTotal = 0;
    for (const p of payments) {
      const items = itemPositions(ctx.db, planId);
      const fees = feePositions(ctx.db, planId);
      const r = allocate({
        paymentKes: p.left,
        today,
        fees: toOpenFees(fees),
        items: toOpenItems(items),
        excess: 'credit',
      });
      const used = r.allocations.reduce((s, a) => s + a.amountKes, 0);
      if (used === 0) break;
      for (const a of r.allocations)
        insert(
          ctx.db,
          `INSERT INTO allocations (payment_id, item_id, fee_id, amount_kes, created_at) VALUES (?,?,?,?,?)`,
          p.id,
          a.target === 'item' ? a.id : null,
          a.target === 'fee' ? a.id : null,
          a.amountKes,
          now,
        );
      insert(
        ctx.db,
        `INSERT INTO credits (plan_id, payment_id, kind, amount_kes, created_at) VALUES (?,?,?,?,?)`,
        planId,
        p.id,
        'applied',
        used,
        now,
      );
      post(ctx, {
        kind: 'credit_applied',
        refType: 'payment',
        refId: p.id,
        memo: `Credit applied on ${plan.code}`,
        lines: [
          { account: ACCOUNTS.credits, side: 'D', amount: used, planId },
          { account: receivableAccount(plan), side: 'C', amount: used, planId },
        ],
      });
      appliedTotal += used;
    }
    if (appliedTotal > 0) {
      audit(ctx, 'credit.apply', 'plan', planId, { amountKes: appliedTotal });
      refreshStatus(ctx, planId);
    }
    return appliedTotal;
  });
}

/** The owner hands a held credit back (cash or M-Pesa outside this app) and records it here. */
export function refundCredit(ctx: Ctx, planId: number, note: string): number {
  return tx(ctx.db, () => {
    const plan = loadPlan(ctx.db, planId);
    const payments = all<{ id: number; left: number }>(
      ctx.db,
      `SELECT p.id,
              p.amount_kes
                - COALESCE((SELECT SUM(amount_kes) FROM allocations WHERE payment_id = p.id), 0)
                - COALESCE((SELECT SUM(amount_kes) FROM credits WHERE payment_id = p.id AND kind = 'refunded'), 0) AS left
         FROM payments p WHERE p.plan_id = ? AND p.is_test = 0 ORDER BY p.received_at, p.id`,
      planId,
    ).filter((p) => p.left > 0);
    const total = payments.reduce((s, p) => s + p.left, 0);
    if (total <= 0) throw conflict('There is no credit to hand back on this plan.', 'no_credit');
    for (const p of payments)
      insert(
        ctx.db,
        `INSERT INTO credits (plan_id, payment_id, kind, amount_kes, created_at) VALUES (?,?,?,?,?)`,
        planId,
        p.id,
        'refunded',
        p.left,
        ctx.now(),
      );
    post(ctx, {
      kind: 'credit_refunded',
      refType: 'plan',
      refId: planId,
      memo: `Credit handed back on ${plan.code}`,
      lines: [
        { account: ACCOUNTS.credits, side: 'D', amount: total, planId },
        { account: ACCOUNTS.cash, side: 'C', amount: total, planId },
      ],
    });
    audit(ctx, 'credit.refund', 'plan', planId, { amountKes: total, note: note.slice(0, 200) });
    return total;
  });
}

/** Owner waives all that is still owed on one late fee, with a reason. */
export function waiveLateFee(ctx: Ctx, feeId: number, reason: string): number {
  return tx(ctx.db, () => {
    const fee = get<{ id: number; plan_id: number }>(
      ctx.db,
      'SELECT id, plan_id FROM fees WHERE id = ?',
      feeId,
    );
    if (!fee) throw notFound('We could not find that late fee.');
    const plan = loadPlan(ctx.db, fee.plan_id);
    const pos = feePositions(ctx.db, plan.id).find((f) => f.id === feeId);
    if (!pos || pos.outstandingKes <= 0)
      throw conflict('That late fee is already paid or waived.', 'nothing_to_waive');
    insert(
      ctx.db,
      `INSERT INTO waivers (plan_id, kind, fee_id, amount_kes, reason, created_by, created_at) VALUES (?,?,?,?,?,?,?)`,
      plan.id,
      'late_fee',
      feeId,
      pos.outstandingKes,
      reason,
      ctx.actor.id,
      ctx.now(),
    );
    post(ctx, {
      kind: 'waiver',
      refType: 'fee',
      refId: feeId,
      memo: `Late fee waived on ${plan.code}`,
      lines: [
        { account: ACCOUNTS.waivers, side: 'D', amount: pos.outstandingKes, planId: plan.id },
        {
          account: receivableAccount(plan),
          side: 'C',
          amount: pos.outstandingKes,
          planId: plan.id,
        },
      ],
    });
    audit(ctx, 'fee.waive', 'fee', feeId, {
      planId: plan.id,
      amountKes: pos.outstandingKes,
      reason,
    });
    refreshStatus(ctx, plan.id);
    return pos.outstandingKes;
  });
}
