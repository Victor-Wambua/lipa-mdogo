import { releaseOf } from './plans.ts';
import type { ReleaseState } from '../../shared/release.ts';
import { RELEASE_LABEL } from '../../shared/release.ts';
import {
  bucketOf,
  collectionRate,
  summariseRisk,
  type Bucket,
  type RiskSummary,
} from '../../shared/risk.ts';
import { reviewAdvice } from '../../shared/gateway.ts';
import { settlementQuote, type SettlementQuote } from '../../shared/settlement.ts';
import { formatKes } from '../../shared/money.ts';
import {
  addDays,
  firstOfPeriod,
  formatDate,
  nairobiDate,
  periodOf,
  startOfNairobiDay,
  startOfWeek,
} from '../../shared/time.ts';
import { all, get, scalar, tx } from '../db/core.ts';
import { conflict, notFound, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import { listRequests, type ChangeRequestRow } from './changes.ts';
import type { Ctx } from './context.ts';
import { recordPayment, receiptLabel, refundCredit } from './ledger.ts';
import {
  creditBalance,
  feePositions,
  itemPositions,
  loadPlan,
  oldestDaysLate,
  previewPayment,
  toOpenFees,
  totalsOf,
  type FeePos,
  type ItemPos,
  type PlanRow,
  type Totals,
} from './plans.ts';
import { assertPlan, planScope } from './scope.ts';
import { reminderTemplate } from './day.ts';

export type ItemState = 'paid' | 'late' | 'due' | 'upcoming';

export const itemState = (i: ItemPos, today: string): ItemState =>
  i.outstandingKes === 0
    ? 'paid'
    : i.dueDate < today
      ? 'late'
      : i.dueDate === today
        ? 'due'
        : 'upcoming';

export interface PlanSummary {
  id: number;
  code: string;
  customerId: number;
  customerName: string;
  phoneMasked: string;
  productName: string;
  status: PlanRow['status'];
  rescheduled: boolean;
  agreementDate: string;
  totals: Totals;
  nextDue: { itemId: number; seq: number; dueDate: string; outstandingKes: number } | null;
  oldestDaysLate: number;
  bucket: Bucket | null;
  release: ReleaseState;
  ladder: { seq: number; state: ItemState; partial: boolean }[];
}

interface PlanJoinRow extends PlanRow {
  customer_name: string;
  phone_masked: string;
  versions: number;
}

const PLAN_JOIN = `SELECT p.*, c.name AS customer_name, c.phone_masked,
    (SELECT MAX(version) FROM plan_versions v WHERE v.plan_id = p.id) AS versions
  FROM plans p JOIN customers c ON c.id = p.customer_id`;

function summarise(ctx: Ctx, row: PlanJoinRow, today: string): PlanSummary {
  const items = itemPositions(ctx.db, row.id);
  const fees = feePositions(ctx.db, row.id);
  const totals = totalsOf(row, items, fees, creditBalance(ctx.db, row.id));
  const open = items
    .filter((i) => i.outstandingKes > 0)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.seq - b.seq);
  const live = row.status === 'active' || row.status === 'defaulted';
  const late = live ? oldestDaysLate(items, today) : 0;
  const next = open[0];
  return {
    id: row.id,
    code: row.code,
    customerId: row.customer_id,
    customerName: row.customer_name,
    phoneMasked: row.phone_masked,
    productName: row.product_name,
    status: row.status,
    rescheduled: row.versions > 1,
    agreementDate: row.agreement_date,
    totals,
    nextDue:
      live && next
        ? {
            itemId: next.id,
            seq: next.seq,
            dueDate: next.dueDate,
            outstandingKes: next.outstandingKes,
          }
        : null,
    oldestDaysLate: late,
    bucket: row.status === 'active' ? bucketOf(late) : null,
    release: releaseOf(row, items),
    ladder: items.map((i) => ({
      seq: i.seq,
      state: itemState(i, today),
      partial: i.outstandingKes > 0 && i.paidKes > 0,
    })),
  };
}

export function listPlans(
  ctx: Ctx,
  filter: { status?: string; q?: string; customerId?: number } = {},
): PlanSummary[] {
  const today = nairobiDate(ctx.now());
  const scope = planScope(ctx);
  const rows = all<PlanJoinRow>(
    ctx.db,
    `${PLAN_JOIN} WHERE (? IS NULL OR p.customer_id = ?) AND (? IS NULL OR p.customer_id = ?) ORDER BY p.id DESC`,
    scope,
    scope,
    filter.customerId ?? null,
    filter.customerId ?? null,
  );
  const q = filter.q?.trim().toLowerCase();
  return rows
    .filter((r) => !filter.status || r.status === filter.status)
    .filter(
      (r) =>
        !q || [r.code, r.customer_name, r.product_name].some((s) => s.toLowerCase().includes(q)),
    )
    .map((r) => summarise(ctx, r, today))
    .sort(
      (a, b) =>
        Number(b.oldestDaysLate > 0) - Number(a.oldestDaysLate > 0) ||
        b.oldestDaysLate - a.oldestDaysLate ||
        b.id - a.id,
    );
}

export interface PaymentView {
  id: number;
  receiptNo: string;
  amountKes: number;
  method: string;
  isTest: boolean;
  receivedAt: number;
  mpesaReceipt: string | null;
  payerMasked: string | null;
  allocatedKes: number;
  creditKes: number;
}

export interface VersionView {
  version: number;
  kind: 'agreed' | 'reschedule';
  reason: string;
  createdAt: number;
  dueDates: Record<number, string>;
}

export interface PlanDetail {
  summary: PlanSummary;
  agreementText: string;
  agreementHash: string;
  terms: {
    cashPriceKes: number;
    depositPercent: number;
    planFeeKes: number;
    instalments: number;
    frequency: string;
    graceDays: number;
    lateFeeFlatKes: number;
    capPerInstalmentKes: number;
    capTotalKes: number;
    release: string;
    releaseLabel: string;
    excessMode: string;
    waiveFeeOnSettle: boolean;
    totalOwedKes: number;
    templateName: string;
  };
  items: (ItemPos & {
    state: ItemState;
    originalDueDate: string;
    moved: boolean;
    fee: FeePos | null;
  })[];
  fees: FeePos[];
  payments: PaymentView[];
  versions: VersionView[];
  requests: ChangeRequestRow[];
  settlement: SettlementQuote | null;
  settlementApproved: { payKes: number; waiveKes: number; validOn: string } | null;
  statusReason: string;
  statusAt: number | null;
}

export function planDetail(ctx: Ctx, planId: number): PlanDetail {
  assertPlan(ctx, planId);
  const today = nairobiDate(ctx.now());
  const row = get<PlanJoinRow>(ctx.db, `${PLAN_JOIN} WHERE p.id = ?`, planId) as PlanJoinRow;
  const summary = summarise(ctx, row, today);
  const items = itemPositions(ctx.db, planId);
  const fees = feePositions(ctx.db, planId);
  const payments = all<{
    id: number;
    series: string;
    no: number;
    amount_kes: number;
    method: string;
    is_test: number;
    received_at: number;
    mpesa_receipt: string | null;
    payer_masked: string | null;
    allocated: number;
    refunded: number;
  }>(
    ctx.db,
    `SELECT p.id, r.series, r.no, p.amount_kes, p.method, p.is_test, p.received_at, p.mpesa_receipt, p.payer_masked,
            COALESCE((SELECT SUM(amount_kes) FROM allocations WHERE payment_id = p.id), 0) AS allocated,
            COALESCE((SELECT SUM(amount_kes) FROM credits WHERE payment_id = p.id AND kind = 'refunded'), 0) AS refunded
       FROM payments p JOIN receipts r ON r.payment_id = p.id WHERE p.plan_id = ? ORDER BY p.received_at DESC, p.id DESC`,
    planId,
  ).map((p) => ({
    id: p.id,
    receiptNo: receiptLabel(p.series, p.no),
    amountKes: p.amount_kes,
    method: p.method,
    isTest: p.is_test === 1,
    receivedAt: p.received_at,
    mpesaReceipt: p.mpesa_receipt,
    payerMasked: p.payer_masked,
    allocatedKes: p.allocated,
    creditKes: p.is_test === 1 ? 0 : p.amount_kes - p.allocated - p.refunded,
  }));
  const versions = all<{
    version: number;
    kind: 'agreed' | 'reschedule';
    reason: string;
    created_at: number;
    id: number;
  }>(
    ctx.db,
    'SELECT id, version, kind, reason, created_at FROM plan_versions WHERE plan_id = ? ORDER BY version',
    planId,
  ).map((v) => ({
    version: v.version,
    kind: v.kind,
    reason: v.reason,
    createdAt: v.created_at,
    dueDates: Object.fromEntries(
      all<{ item_id: number; due_date: string }>(
        ctx.db,
        'SELECT item_id, due_date FROM item_due_dates WHERE version_id = ?',
        v.id,
      ).map((d) => [d.item_id, d.due_date]),
    ),
  }));
  const live = row.status === 'active';
  const settlement = live
    ? settlementQuote({
        today,
        fees: toOpenFees(fees),
        items: items.map((i) => ({
          dueDate: i.dueDate,
          outstandingKes: i.outstandingKes,
          feeKes: i.feeKes,
        })),
        waiveFutureFee: row.waive_fee_on_settle === 1,
      })
    : null;
  const approved = get<{ settle_pay_kes: number; settle_waive_kes: number; valid_on: string }>(
    ctx.db,
    `SELECT settle_pay_kes, settle_waive_kes, valid_on FROM change_requests WHERE plan_id = ? AND kind = 'early_settlement' AND status = 'approved' AND valid_on = ?`,
    planId,
    today,
  );
  return {
    summary,
    agreementText: row.agreement_text,
    agreementHash: row.agreement_hash,
    terms: {
      cashPriceKes: row.cash_price_kes,
      depositPercent: row.deposit_percent,
      planFeeKes: row.plan_fee_kes,
      instalments: row.instalments,
      frequency: row.frequency,
      graceDays: row.grace_days,
      lateFeeFlatKes: row.late_fee_flat_kes,
      capPerInstalmentKes: row.late_fee_cap_instalment_kes,
      capTotalKes: row.late_fee_cap_total_kes,
      release: row.release_rule,
      releaseLabel: RELEASE_LABEL[row.release_rule],
      excessMode: row.excess_mode,
      waiveFeeOnSettle: row.waive_fee_on_settle === 1,
      totalOwedKes: row.total_owed_kes,
      templateName: row.template_name,
    },
    items: items.map((i) => ({
      ...i,
      state: itemState(i, today),
      moved: i.dueDate !== i.originalDueDate,
      fee: fees.find((f) => f.itemId === i.id) ?? null,
    })),
    fees,
    payments,
    versions,
    requests: listRequests(ctx, planId),
    settlement,
    settlementApproved: approved
      ? {
          payKes: approved.settle_pay_kes,
          waiveKes: approved.settle_waive_kes,
          validOn: approved.valid_on,
        }
      : null,
    statusReason: row.status_reason,
    statusAt: row.status_at,
  };
}

/** "What if I pay KES X now": the same allocation the real payment would get, written nowhere. */
export function whatIf(ctx: Ctx, planId: number, amountKes: number) {
  assertPlan(ctx, planId);
  const plan = loadPlan(ctx.db, planId);
  const today = nairobiDate(ctx.now());
  if (!Number.isSafeInteger(amountKes) || amountKes < 1)
    throw unprocessable('Enter a whole number of shillings.', 'amount');
  const result = previewPayment(ctx.db, plan, amountKes, today);
  const items = itemPositions(ctx.db, planId);
  const fees = feePositions(ctx.db, planId);
  const lines = result.allocations.map((a) => {
    if (a.target === 'fee') {
      const f = fees.find((x) => x.id === a.id) as FeePos;
      return {
        label: `Late fee for instalment ${f.itemSeq}`,
        amountKes: a.amountKes,
        leftKes: f.outstandingKes - a.amountKes,
      };
    }
    const i = items.find((x) => x.id === a.id) as ItemPos;
    return {
      label: i.kind === 'deposit' ? 'Deposit' : `Instalment ${i.seq}`,
      amountKes: a.amountKes,
      leftKes: i.outstandingKes - a.amountKes,
    };
  });
  const totals = totalsOf(plan, items, fees, creditBalance(ctx.db, planId));
  return {
    lines,
    creditKes: result.creditKes,
    outstandingAfterKes: Math.max(0, totals.outstandingKes - (amountKes - result.creditKes)),
  };
}

// ---- dashboard -----------------------------------------------------------------------------------

export interface Overview {
  today: string;
  collected: { todayKes: number; weekKes: number; monthKes: number };
  dueThisWeek: { kes: number; items: number };
  overdue: { kes: number; plans: number };
  risk: RiskSummary;
  defaultedKes: number;
  collectionRatePercent: number;
  expectedToDateKes: number;
  paidOfExpectedKes: number;
  states: {
    active: number;
    completed: number;
    rescheduled: number;
    defaulted: number;
    cancelled: number;
  };
  exceptionsOpen: number;
  pendingRequests: number;
  worst: PlanSummary[];
}

export function overview(ctx: Ctx): Overview {
  const now = ctx.now();
  const today = nairobiDate(now);
  const sum = (from: number) =>
    scalar<number>(
      ctx.db,
      'SELECT COALESCE(SUM(amount_kes),0) FROM payments WHERE is_test = 0 AND received_at >= ? AND received_at <= ?',
      [from, now],
      0,
    );
  const collected = {
    todayKes: sum(startOfNairobiDay(today)),
    weekKes: sum(startOfNairobiDay(startOfWeek(today))),
    monthKes: sum(startOfNairobiDay(firstOfPeriod(periodOf(today)))),
  };
  const plans = all<PlanJoinRow>(ctx.db, `${PLAN_JOIN} ORDER BY p.id`);
  const summaries = plans.map((p) => summarise(ctx, p, today));
  const active = summaries.filter((s) => s.status === 'active');
  const risk = summariseRisk(
    active.map((s) => ({
      outstandingKes: s.totals.outstandingKes,
      oldestDaysLate: s.oldestDaysLate,
    })),
  );
  let dueKes = 0;
  let dueItems = 0;
  let overdueKes = 0;
  let expected = 0;
  let paidOfExpected = 0;
  const weekEnd = addDays(today, 6);
  for (const s of active) {
    for (const i of itemPositions(ctx.db, s.id)) {
      if (i.dueDate >= today && i.dueDate <= weekEnd && i.outstandingKes > 0) {
        dueKes += i.outstandingKes;
        dueItems += 1;
      }
      if (i.dueDate < today && i.outstandingKes > 0) overdueKes += i.outstandingKes;
      if (i.dueDate <= today) {
        expected += i.amountKes - i.waivedKes;
        paidOfExpected += i.paidKes;
      }
    }
  }
  const by = (st: PlanRow['status']) => summaries.filter((s) => s.status === st).length;
  return {
    today,
    collected,
    dueThisWeek: { kes: dueKes, items: dueItems },
    overdue: { kes: overdueKes, plans: active.filter((s) => s.oldestDaysLate > 0).length },
    risk,
    defaultedKes: summaries
      .filter((s) => s.status === 'defaulted')
      .reduce((a, s) => a + s.totals.outstandingKes, 0),
    collectionRatePercent: collectionRate(expected, paidOfExpected),
    expectedToDateKes: expected,
    paidOfExpectedKes: paidOfExpected,
    states: {
      active: by('active'),
      completed: by('completed'),
      rescheduled: active.filter((s) => s.rescheduled).length,
      defaulted: by('defaulted'),
      cancelled: by('cancelled'),
    },
    exceptionsOpen: scalar<number>(
      ctx.db,
      `SELECT COUNT(*) FROM exceptions WHERE status = 'open'`,
      [],
      0,
    ),
    pendingRequests: scalar<number>(
      ctx.db,
      `SELECT COUNT(*) FROM change_requests WHERE status = 'pending'`,
      [],
      0,
    ),
    worst: active.filter((s) => s.oldestDaysLate > 0).slice(0, 6),
  };
}

// ---- receipts, statements, certificate, hand-back ---------------------------------------------------

export function receiptView(ctx: Ctx, paymentId: number) {
  const row = get<{
    plan_id: number;
    series: string;
    no: number;
    amount_kes: number;
    issued_at: number;
    is_test: number;
    method: string;
    mpesa_receipt: string | null;
    payer_masked: string | null;
    note: string;
  }>(
    ctx.db,
    `SELECT p.plan_id, r.series, r.no, p.amount_kes, r.issued_at, p.is_test, p.method, p.mpesa_receipt, p.payer_masked, p.note
       FROM payments p JOIN receipts r ON r.payment_id = p.id WHERE p.id = ?`,
    paymentId,
  );
  if (!row) throw notFound('We could not find that receipt.');
  assertPlan(ctx, row.plan_id);
  const plan = loadPlan(ctx.db, row.plan_id);
  const shop = get<{ name: string; place: string }>(
    ctx.db,
    'SELECT name, place FROM shops WHERE id = 1',
  );
  const customer = get<{ name: string; phone_masked: string }>(
    ctx.db,
    'SELECT name, phone_masked FROM customers WHERE id = ?',
    plan.customer_id,
  );
  const lines = all<{ item_id: number | null; fee_id: number | null; amount_kes: number }>(
    ctx.db,
    'SELECT item_id, fee_id, amount_kes FROM allocations WHERE payment_id = ? ORDER BY id',
    paymentId,
  ).map((a) => {
    if (a.fee_id !== null) {
      const f = get<{ seq: number }>(
        ctx.db,
        'SELECT i.seq FROM fees f JOIN schedule_items i ON i.id = f.item_id WHERE f.id = ?',
        a.fee_id,
      ) as { seq: number };
      return { label: `Late fee for instalment ${f.seq}`, amountKes: a.amount_kes };
    }
    const i = get<{ seq: number; kind: string }>(
      ctx.db,
      'SELECT seq, kind FROM schedule_items WHERE id = ?',
      a.item_id as number,
    ) as { seq: number; kind: string };
    return {
      label: i.kind === 'deposit' ? 'Deposit' : `Instalment ${i.seq}`,
      amountKes: a.amount_kes,
    };
  });
  const items = itemPositions(ctx.db, plan.id);
  const totals = totalsOf(
    plan,
    items,
    feePositions(ctx.db, plan.id),
    creditBalance(ctx.db, plan.id),
  );
  const allocated = lines.reduce((s, l) => s + l.amountKes, 0);
  return {
    paymentId,
    receiptNo: receiptLabel(row.series, row.no),
    isTest: row.is_test === 1,
    shopName: shop?.name ?? '',
    shopPlace: shop?.place ?? '',
    customerName: customer?.name ?? '',
    phoneMasked: customer?.phone_masked ?? '',
    planCode: plan.code,
    planId: plan.id,
    productName: plan.product_name,
    amountKes: row.amount_kes,
    issuedAt: row.issued_at,
    mpesaReceipt: row.mpesa_receipt,
    payerMasked: row.payer_masked,
    lines,
    creditKes: row.is_test === 1 ? 0 : row.amount_kes - allocated,
    balanceNowKes: totals.outstandingKes,
  };
}

export function handbackNote(ctx: Ctx, planId: number) {
  assertPlan(ctx, planId);
  const d = planDetail(ctx, planId);
  if (d.summary.status !== 'defaulted')
    throw conflict('A hand-back note is only made for a plan marked defaulted.', 'not_defaulted');
  const shop = get<{ name: string; place: string }>(
    ctx.db,
    'SELECT name, place FROM shops WHERE id = 1',
  );
  const released = d.summary.release === 'released';
  const lines = [
    `Plan ${d.summary.code} for ${d.summary.productName} was marked defaulted by the owner on ${formatDate(nairobiDate(d.statusAt ?? ctx.now()))}.`,
    `Reason recorded: ${d.statusReason}`,
    `Agreed total: ${formatKes(d.terms.totalOwedKes)}. Paid: ${formatKes(d.summary.totals.paidKes)}. Still owed: ${formatKes(d.summary.totals.outstandingKes)}.`,
    released
      ? 'Under the release rule of this plan the goods were already released to the customer.'
      : 'Under the release rule of this plan the goods had not yet been released.',
    released
      ? 'To get the goods back, the shop and the customer need to agree it together and in writing, including what happens to the amount already paid.'
      : 'If the goods are still with the shop, nothing needs to be handed back. The shop and the customer should agree in writing what happens to the amount already paid.',
    'This note is a record of where the plan stands. It is not a demand for payment, it does not authorise taking any goods, and it is not legal advice. Confirm the next steps with a professional.',
  ];
  return {
    shopName: shop?.name ?? '',
    shopPlace: shop?.place ?? '',
    planCode: d.summary.code,
    customerName: d.summary.customerName,
    phoneMasked: d.summary.phoneMasked,
    productName: d.summary.productName,
    released,
    lines,
  };
}

// ---- exceptions ---------------------------------------------------------------------------------

export interface ExceptionView {
  id: number;
  kind: 'gateway_review' | 'credit_held';
  planId: number | null;
  planCode: string | null;
  amountKes: number;
  raisedAt: number;
  mpesaReceipt: string | null;
  phoneMasked: string | null;
  details: string;
  status: 'open' | 'resolved' | 'dismissed';
  resolution: string;
  why: string;
  steps: string[];
}

export function listExceptions(ctx: Ctx, status?: string): ExceptionView[] {
  return all<{
    id: number;
    kind: 'gateway_review' | 'credit_held';
    plan_id: number | null;
    code: string | null;
    amount_kes: number;
    raised_at: number;
    mpesa_receipt: string | null;
    phone_masked: string | null;
    details: string;
    status: 'open' | 'resolved' | 'dismissed';
    resolution: string;
    source_ref: string;
  }>(
    ctx.db,
    `SELECT e.*, p.code FROM exceptions e LEFT JOIN plans p ON p.id = e.plan_id
      WHERE (? IS NULL OR e.status = ?) ORDER BY (e.status = 'open') DESC, e.id DESC LIMIT 100`,
    status ?? null,
    status ?? null,
  ).map((e) => {
    const advice =
      e.kind === 'credit_held'
        ? {
            why: 'Money arrived when nothing was owed, so it is held as a credit on the plan.',
            steps: [
              'Check the M-Pesa message from the customer.',
              'Hand the money back and record it here, or keep it for a new plan and say so in a note.',
            ],
          }
        : reviewAdvice(
            /late_success/.test(e.details) || /after the gateway/.test(e.details)
              ? ['late_success']
              : /disagree/.test(e.details)
                ? ['callback_query_mismatch']
                : [],
          );
    return {
      id: e.id,
      kind: e.kind,
      planId: e.plan_id,
      planCode: e.code,
      amountKes: e.amount_kes,
      raisedAt: e.raised_at,
      mpesaReceipt: e.mpesa_receipt,
      phoneMasked: e.phone_masked,
      details: e.details,
      status: e.status,
      resolution: e.resolution,
      why: advice.why,
      steps: advice.steps,
    };
  });
}

export type ExceptionAction = 'apply' | 'dismiss' | 'refund';

/** A person decides. `apply` records the money on the plan (the person has seen it in the M-Pesa statement); `refund` hands a held credit back. */
export function resolveException(
  ctx: Ctx,
  id: number,
  action: ExceptionAction,
  note: string,
): void {
  tx(ctx.db, () => {
    const e = get<{
      id: number;
      kind: string;
      plan_id: number | null;
      status: string;
      source_ref: string;
      amount_kes: number;
      mpesa_receipt: string | null;
      phone_masked: string | null;
    }>(ctx.db, 'SELECT * FROM exceptions WHERE id = ?', id);
    if (!e) throw notFound('We could not find that item.');
    if (e.status !== 'open')
      throw conflict('That item has already been dealt with.', 'already_resolved');
    let paymentId: number | null = null;
    let status: 'resolved' | 'dismissed' = 'resolved';
    if (action === 'dismiss') status = 'dismissed';
    else if (action === 'apply') {
      if (e.kind !== 'gateway_review' || e.plan_id === null)
        throw unprocessable('Only a payment held for review can be applied.', 'action');
      paymentId = recordPayment(ctx, {
        planId: e.plan_id,
        amountKes: e.amount_kes,
        method: 'mpesa_prompt',
        sourceRef: e.source_ref,
        mpesaReceipt: e.mpesa_receipt,
        payerMasked: e.phone_masked,
        note: 'Applied from the exceptions queue',
      }).paymentId;
    } else {
      if (e.kind !== 'credit_held' || e.plan_id === null)
        throw unprocessable('Only a held credit can be handed back.', 'action');
      refundCredit(ctx, e.plan_id, note);
    }
    ctx.db
      .prepare(
        `UPDATE exceptions SET status = ?, resolution = ?, payment_id = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'open'`,
      )
      .run(status, note, paymentId, ctx.actor.id, ctx.now(), id);
    audit(ctx, `exception.${action}`, 'exception', id, { planId: e.plan_id });
  });
}

// ---- reminders and audit ---------------------------------------------------------------------------

export function listReminders(ctx: Ctx) {
  const latest = scalar<string>(ctx.db, 'SELECT MAX(drafted_on) FROM reminders', [], '');
  const drafts = all<{
    id: number;
    kind: 'due_soon' | 'overdue';
    body: string;
    code: string;
    customer_name: string;
    plan_id: number;
  }>(
    ctx.db,
    `SELECT r.id, r.kind, r.body, p.code, p.id AS plan_id, c.name AS customer_name FROM reminders r
       JOIN plans p ON p.id = r.plan_id JOIN customers c ON c.id = p.customer_id
      WHERE r.drafted_on = ? ORDER BY (r.kind = 'overdue') DESC, p.code`,
    latest,
  ).map((r) => ({
    id: r.id,
    kind: r.kind,
    body: r.body,
    planCode: r.code,
    planId: r.plan_id,
    customerName: r.customer_name,
  }));
  return {
    draftedOn: latest || null,
    drafts,
    templates: {
      due_soon: reminderTemplate(ctx, 'due_soon'),
      overdue: reminderTemplate(ctx, 'overdue'),
    },
  };
}

export function auditLog(ctx: Ctx, limit = 100) {
  return all<{
    id: number;
    at: number;
    actor_name: string;
    actor_role: string;
    action: string;
    entity: string;
    entity_id: string;
    detail: string;
  }>(
    ctx.db,
    'SELECT id, at, actor_name, actor_role, action, entity, entity_id, detail FROM audit_log ORDER BY id DESC LIMIT ?',
    Math.min(limit, 300),
  ).map((r) => ({
    id: r.id,
    at: r.at,
    actor: r.actor_name,
    role: r.actor_role,
    action: r.action,
    entity: r.entity,
    entityId: r.entity_id,
    detail: JSON.parse(r.detail) as Record<string, unknown>,
  }));
}
