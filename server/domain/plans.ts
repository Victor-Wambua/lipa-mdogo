import { allocate, type OpenFee, type OpenItem, type ExcessMode } from '../../shared/allocation.ts';
import { ACCOUNTS, type AccountId } from '../../shared/accounts.ts';
import { buildAgreement, type Agreement } from '../../shared/agreement.ts';
import { effectiveRule, type LateFeeRule, validateRule } from '../../shared/lateFee.ts';
import { releaseState, type ReleaseRule, type ReleaseState } from '../../shared/release.ts';
import {
  buildSchedule,
  depositFor,
  totalOwedKes,
  validateTerms,
  type Frequency,
  type PlanTerms,
  type ScheduleLine,
} from '../../shared/schedule.ts';
import { daysLate } from '../../shared/risk.ts';
import { nairobiDate } from '../../shared/time.ts';
import { all, get, insert, tx } from '../db/core.ts';
import type { Db } from '../db/core.ts';
import { sha256Hex, hmacHex } from '../lib/crypto.ts';
import { conflict, notFound, unprocessable } from '../lib/errors.ts';
import { normalisePhone, maskPhone } from '../../shared/phone.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { post } from './journal.ts';

export type PlanStatus = 'active' | 'completed' | 'defaulted' | 'cancelled';

export interface PlanRow {
  id: number;
  code: string;
  customer_id: number;
  product_id: number;
  product_name: string;
  template_id: number;
  template_name: string;
  cash_price_kes: number;
  deposit_percent: number;
  plan_fee_kes: number;
  instalments: number;
  frequency: Frequency;
  agreement_date: string;
  grace_days: number;
  late_fee_flat_kes: number;
  late_fee_cap_instalment_kes: number;
  late_fee_cap_total_kes: number;
  release_rule: ReleaseRule;
  excess_mode: ExcessMode;
  waive_fee_on_settle: number;
  total_owed_kes: number;
  agreement_text: string;
  agreement_hash: string;
  confirmed_phone_masked: string;
  created_at: number;
  status: PlanStatus;
  status_reason: string;
  status_at: number | null;
}

export const loadPlan = (db: Db, id: number): PlanRow => {
  const p = get<PlanRow>(db, 'SELECT * FROM plans WHERE id = ?', id);
  if (!p) throw notFound('We could not find that plan.');
  return p;
};

export const ruleOf = (p: PlanRow): LateFeeRule => ({
  flatKes: p.late_fee_flat_kes,
  capPerInstalmentKes: p.late_fee_cap_instalment_kes,
  capTotalKes: p.late_fee_cap_total_kes,
  graceDays: p.grace_days,
});

/** The account that holds this plan's unpaid balance: a defaulted plan's balance is kept apart. */
export const receivableAccount = (p: Pick<PlanRow, 'status'>): AccountId =>
  p.status === 'defaulted' ? ACCOUNTS.defaulted : ACCOUNTS.receivable;

export interface ItemPos {
  id: number;
  seq: number;
  kind: 'deposit' | 'instalment';
  principalKes: number;
  feeKes: number;
  amountKes: number;
  dueDate: string;
  paidKes: number;
  waivedKes: number;
  outstandingKes: number;
  /** Version id of the current due date (1 for the agreed one, higher after a reschedule). */
  originalDueDate: string;
}

export interface FeePos {
  id: number;
  itemId: number;
  itemSeq: number;
  amountKes: number;
  assessedOn: string;
  paidKes: number;
  waivedKes: number;
  outstandingKes: number;
}

interface ItemRow {
  id: number;
  seq: number;
  kind: 'deposit' | 'instalment';
  principal_kes: number;
  fee_kes: number;
  amount_kes: number;
  due_date: string;
  original_due: string;
  paid: number;
  waived: number;
}

/** Every instalment of a plan with its current due date, what has been paid and waived, and what is left. */
export function itemPositions(db: Db, planId: number): ItemPos[] {
  return all<ItemRow>(
    db,
    `SELECT i.id, i.seq, i.kind, i.principal_kes, i.fee_kes, i.amount_kes,
            (SELECT due_date FROM item_due_dates WHERE item_id = i.id ORDER BY version_id DESC LIMIT 1) AS due_date,
            (SELECT due_date FROM item_due_dates WHERE item_id = i.id ORDER BY version_id ASC LIMIT 1) AS original_due,
            COALESCE((SELECT SUM(amount_kes) FROM allocations WHERE item_id = i.id), 0) AS paid,
            COALESCE((SELECT SUM(amount_kes) FROM waivers WHERE item_id = i.id), 0) AS waived
       FROM schedule_items i WHERE i.plan_id = ? ORDER BY i.seq`,
    planId,
  ).map((r) => ({
    id: r.id,
    seq: r.seq,
    kind: r.kind,
    principalKes: r.principal_kes,
    feeKes: r.fee_kes,
    amountKes: r.amount_kes,
    dueDate: r.due_date,
    originalDueDate: r.original_due,
    paidKes: r.paid,
    waivedKes: r.waived,
    outstandingKes: r.amount_kes - r.paid - r.waived,
  }));
}

export function feePositions(db: Db, planId: number): FeePos[] {
  return all<{
    id: number;
    item_id: number;
    seq: number;
    amount_kes: number;
    assessed_on: string;
    paid: number;
    waived: number;
  }>(
    db,
    `SELECT f.id, f.item_id, i.seq, f.amount_kes, f.assessed_on,
            COALESCE((SELECT SUM(amount_kes) FROM allocations WHERE fee_id = f.id), 0) AS paid,
            COALESCE((SELECT SUM(amount_kes) FROM waivers WHERE fee_id = f.id), 0) AS waived
       FROM fees f JOIN schedule_items i ON i.id = f.item_id WHERE f.plan_id = ? ORDER BY f.assessed_on, f.id`,
    planId,
  ).map((r) => ({
    id: r.id,
    itemId: r.item_id,
    itemSeq: r.seq,
    amountKes: r.amount_kes,
    assessedOn: r.assessed_on,
    paidKes: r.paid,
    waivedKes: r.waived,
    outstandingKes: r.amount_kes - r.paid - r.waived,
  }));
}

/** Money received on the plan and not yet applied to anything (excludes sandbox test payments). */
export const creditBalance = (db: Db, planId: number): number =>
  (
    get<{ c: number }>(
      db,
      `SELECT COALESCE(SUM(p.amount_kes
                - COALESCE((SELECT SUM(amount_kes) FROM allocations WHERE payment_id = p.id), 0)
                - COALESCE((SELECT SUM(amount_kes) FROM credits WHERE payment_id = p.id AND kind = 'refunded'), 0)), 0) AS c
         FROM payments p WHERE p.plan_id = ? AND p.is_test = 0`,
      planId,
    ) as { c: number }
  ).c;

export interface Totals {
  owedKes: number;
  paidKes: number;
  waivedKes: number;
  lateFeesKes: number;
  outstandingKes: number;
  creditKes: number;
}

export function totalsOf(
  plan: PlanRow,
  items: ItemPos[],
  fees: FeePos[],
  creditKes: number,
): Totals {
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  return {
    owedKes: plan.total_owed_kes + sum(fees.map((f) => f.amountKes)),
    paidKes: sum(items.map((i) => i.paidKes)) + sum(fees.map((f) => f.paidKes)),
    waivedKes: sum(items.map((i) => i.waivedKes)) + sum(fees.map((f) => f.waivedKes)),
    lateFeesKes: sum(fees.map((f) => f.amountKes)),
    outstandingKes:
      plan.status === 'cancelled'
        ? 0
        : sum(items.map((i) => i.outstandingKes)) + sum(fees.map((f) => f.outstandingKes)),
    creditKes,
  };
}

export function releaseOf(plan: PlanRow, items: ItemPos[]): ReleaseState {
  const deposit = items.find((i) => i.kind === 'deposit');
  return releaseState({
    rule: plan.release_rule,
    totalOwedKes: plan.total_owed_kes,
    settledKes: items.reduce((s, i) => s + i.paidKes + i.waivedKes, 0),
    depositSettled: !deposit || deposit.outstandingKes === 0,
  });
}

export const toOpenItems = (items: ItemPos[]): OpenItem[] =>
  items.map((i) => ({
    id: i.id,
    seq: i.seq,
    dueDate: i.dueDate,
    outstandingKes: i.outstandingKes,
  }));
export const toOpenFees = (fees: FeePos[]): OpenFee[] =>
  fees.map((f) => ({ id: f.id, outstandingKes: f.outstandingKes, assessedOn: f.assessedOn }));

/** Days late of the oldest overdue instalment, counted from its due date. 0 when none is overdue. */
export function oldestDaysLate(items: ItemPos[], today: string): number {
  let worst = 0;
  for (const i of items)
    if (i.outstandingKes > 0) worst = Math.max(worst, daysLate(i.dueDate, today));
  return worst;
}

/** What one payment would do right now. Writes nothing. */
export function previewPayment(db: Db, plan: PlanRow, amountKes: number, today: string) {
  const items = itemPositions(db, plan.id);
  const fees = feePositions(db, plan.id);
  const live = plan.status === 'cancelled';
  return allocate({
    paymentKes: amountKes,
    today,
    fees: live ? [] : toOpenFees(fees),
    items: live ? [] : toOpenItems(items),
    excess: plan.excess_mode,
  });
}

/** Mark the plan completed when nothing is owed. Returns true if it just completed. */
export function refreshStatus(ctx: Ctx, planId: number): boolean {
  const plan = loadPlan(ctx.db, planId);
  if (plan.status !== 'active' && plan.status !== 'defaulted') return false;
  const items = itemPositions(ctx.db, planId);
  const fees = feePositions(ctx.db, planId);
  const owed = [...items.map((i) => i.outstandingKes), ...fees.map((f) => f.outstandingKes)];
  if (owed.some((n) => n > 0)) return false;
  ctx.db
    .prepare('UPDATE plans SET status = ?, status_at = ?, status_reason = ? WHERE id = ?')
    .run('completed', ctx.now(), '', planId);
  audit(ctx, 'plan.completed', 'plan', planId, { from: plan.status });
  return true;
}

// ---- quote and create -------------------------------------------------------------------------

export interface QuoteInput {
  customerId: number;
  productId: number;
  templateId: number;
}

export interface Quote {
  customerId: number;
  productId: number;
  templateId: number;
  customerName: string;
  productName: string;
  templateName: string;
  terms: PlanTerms;
  schedule: ScheduleLine[];
  rule: LateFeeRule;
  release: ReleaseRule;
  excess: ExcessMode;
  waiveFeeOnSettle: boolean;
  agreement: Agreement;
  /** SHA-256 of the agreement text, which the caller must echo to create the plan. */
  summaryHash: string;
  depositKes: number;
  totalKes: number;
  /** Shown as a number: the extra cost of paying in instalments. */
  totalCostOfCreditKes: number;
}

interface CustomerRow {
  id: number;
  name: string;
  phone_masked: string;
  phone_hash: string;
}

/** Work out the terms from the shop's own records. Writes nothing. The client sends ids, never amounts. */
export async function quotePlan(ctx: Ctx, input: QuoteInput): Promise<Quote> {
  const customer = get<CustomerRow>(
    ctx.db,
    'SELECT id, name, phone_masked, phone_hash FROM customers WHERE id = ?',
    input.customerId,
  );
  if (!customer) throw notFound('Choose a customer from the list.');
  const product = get<{ id: number; name: string; cash_price_kes: number; active: number }>(
    ctx.db,
    'SELECT id, name, cash_price_kes, active FROM products WHERE id = ?',
    input.productId,
  );
  if (!product || product.active !== 1) throw notFound('Choose a product from the list.');
  const tpl = get<{
    id: number;
    name: string;
    deposit_percent: number;
    instalments: number;
    frequency: Frequency;
    grace_days: number;
    plan_fee_kes: number;
    late_fee_flat_kes: number;
    late_fee_cap_instalment_kes: number;
    late_fee_cap_total_kes: number;
    release_rule: ReleaseRule;
    active: number;
  }>(ctx.db, 'SELECT * FROM plan_templates WHERE id = ?', input.templateId);
  if (!tpl || tpl.active !== 1) throw notFound('Choose a plan template from the list.');
  const shop = get<{ name: string; excess_mode: ExcessMode; waive_fee_on_settle: number }>(
    ctx.db,
    'SELECT name, excess_mode, waive_fee_on_settle FROM shops WHERE id = 1',
  );
  if (!shop) throw notFound('Set up the shop first.');

  const terms: PlanTerms = {
    cashPriceKes: product.cash_price_kes,
    depositPercent: tpl.deposit_percent,
    planFeeKes: tpl.plan_fee_kes,
    instalments: tpl.instalments,
    frequency: tpl.frequency,
    agreementDate: nairobiDate(ctx.now()),
  };
  const problem = validateTerms(terms);
  if (problem) throw unprocessable(`This plan does not fit this product. ${problem}`, 'templateId');
  const rule = effectiveRule(
    {
      flatKes: tpl.late_fee_flat_kes,
      capPerInstalmentKes: tpl.late_fee_cap_instalment_kes,
      capTotalKes: tpl.late_fee_cap_total_kes,
      graceDays: tpl.grace_days,
    },
    terms.cashPriceKes,
  );
  const ruleProblem = validateRule(rule);
  if (ruleProblem) throw unprocessable(`This plan's late fee rule is not valid. ${ruleProblem}`);
  const schedule = buildSchedule(terms);
  const agreement = buildAgreement({
    shopName: shop.name,
    customerName: customer.name,
    customerPhoneMasked: customer.phone_masked,
    productName: product.name,
    terms,
    schedule,
    rule,
    release: tpl.release_rule,
    excess: shop.excess_mode,
    waiveFeeOnSettle: shop.waive_fee_on_settle === 1,
  });
  return {
    customerId: customer.id,
    productId: product.id,
    templateId: tpl.id,
    customerName: customer.name,
    productName: product.name,
    templateName: tpl.name,
    terms,
    schedule,
    rule,
    release: tpl.release_rule,
    excess: shop.excess_mode,
    waiveFeeOnSettle: shop.waive_fee_on_settle === 1,
    agreement,
    summaryHash: await sha256Hex(agreement.text),
    depositKes: depositFor(terms.cashPriceKes, terms.depositPercent),
    totalKes: totalOwedKes(terms),
    totalCostOfCreditKes: terms.planFeeKes,
  };
}

export interface CreateInput extends QuoteInput {
  /** The hash the screen showed: must equal the hash of the agreement as it stands now. */
  summaryHash: string;
  /** The customer's phone number, typed by the customer to confirm. */
  confirmPhone: string;
}

const DUPLICATE_WINDOW_MS = 10 * 60_000;

export async function createPlan(
  ctx: Ctx,
  phoneKey: string,
  input: CreateInput,
): Promise<{ planId: number; code: string }> {
  const quote = await quotePlan(ctx, input);
  if (quote.summaryHash !== input.summaryHash)
    throw conflict(
      'The terms changed after you looked at them. Nothing was agreed. Review the new summary and confirm again.',
      'terms_changed',
    );
  const phone = normalisePhone(input.confirmPhone);
  if (!phone) throw unprocessable('Type the customer’s number like 0712 345 678.', 'confirmPhone');
  const customer = get<CustomerRow>(
    ctx.db,
    'SELECT id, name, phone_masked, phone_hash FROM customers WHERE id = ?',
    input.customerId,
  ) as CustomerRow;
  if ((await hmacHex(phoneKey, phone)) !== customer.phone_hash)
    throw unprocessable(
      'That number does not match the customer’s number on file. Ask the customer to type their own number.',
      'confirmPhone',
      'phone_mismatch',
    );

  return tx(ctx.db, () => {
    const recent = get<{ code: string }>(
      ctx.db,
      `SELECT code FROM plans WHERE customer_id = ? AND product_id = ? AND status = 'active' AND created_at > ?`,
      quote.customerId,
      quote.productId,
      ctx.now() - DUPLICATE_WINDOW_MS,
    );
    if (recent)
      throw conflict(
        `This customer already has a plan for this product that was just created (${recent.code}). Open it instead of making a second one.`,
        'possible_duplicate',
      );
    const t = quote.terms;
    const seqNo =
      (get<{ n: number }>(ctx.db, 'SELECT COUNT(*) AS n FROM plans') as { n: number }).n + 1;
    const code = `P${String(seqNo).padStart(4, '0')}`;
    const planId = insert(
      ctx.db,
      `INSERT INTO plans (code, customer_id, product_id, product_name, template_id, template_name,
         cash_price_kes, deposit_percent, plan_fee_kes, instalments, frequency, agreement_date, grace_days,
         late_fee_flat_kes, late_fee_cap_instalment_kes, late_fee_cap_total_kes, release_rule, excess_mode,
         waive_fee_on_settle, total_owed_kes, agreement_text, agreement_hash, confirmed_phone_masked, created_at, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      code,
      quote.customerId,
      quote.productId,
      quote.productName,
      quote.templateId,
      quote.templateName,
      t.cashPriceKes,
      t.depositPercent,
      t.planFeeKes,
      t.instalments,
      t.frequency,
      t.agreementDate,
      quote.rule.graceDays,
      quote.rule.flatKes,
      quote.rule.capPerInstalmentKes,
      quote.rule.capTotalKes,
      quote.release,
      quote.excess,
      quote.waiveFeeOnSettle ? 1 : 0,
      quote.totalKes,
      quote.agreement.text,
      quote.summaryHash,
      maskPhone(phone),
      ctx.now(),
      ctx.actor.id,
    );
    const versionId = insert(
      ctx.db,
      `INSERT INTO plan_versions (plan_id, version, kind, reason, approved_by, created_at) VALUES (?,?,?,?,?,?)`,
      planId,
      1,
      'agreed',
      'Agreed at the counter',
      ctx.actor.id,
      ctx.now(),
    );
    for (const l of quote.schedule) {
      const itemId = insert(
        ctx.db,
        `INSERT INTO schedule_items (plan_id, seq, kind, principal_kes, fee_kes, amount_kes) VALUES (?,?,?,?,?,?)`,
        planId,
        l.seq,
        l.kind,
        l.principalKes,
        l.feeKes,
        l.amountKes,
      );
      ctx.db
        .prepare('INSERT INTO item_due_dates (version_id, item_id, due_date) VALUES (?,?,?)')
        .run(versionId, itemId, l.dueDate);
    }
    post(ctx, {
      kind: 'plan_created',
      refType: 'plan',
      refId: planId,
      memo: `Plan ${code}`,
      lines: [
        { account: ACCOUNTS.receivable, side: 'D', amount: quote.totalKes, planId },
        { account: ACCOUNTS.sales, side: 'C', amount: t.cashPriceKes, planId },
        ...(t.planFeeKes > 0
          ? [{ account: ACCOUNTS.planFees, side: 'C' as const, amount: t.planFeeKes, planId }]
          : []),
      ],
    });
    audit(ctx, 'plan.create', 'plan', planId, {
      code,
      customerId: quote.customerId,
      productId: quote.productId,
      cashPriceKes: t.cashPriceKes,
      totalKes: quote.totalKes,
      agreementHash: quote.summaryHash,
    });
    return { planId, code };
  });
}
