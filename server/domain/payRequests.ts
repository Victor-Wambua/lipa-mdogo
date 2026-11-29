import {
  describeFlags,
  MOCK_GATEWAY_CAP_KES,
  reviewAdvice,
  SANDBOX_CHARGE_KES,
  type GatewayPayment,
  type GatewayStatus,
  type ProviderId,
} from '../../shared/gateway.ts';
import { formatKes } from '../../shared/money.ts';
import { maskPhone, normalisePhone } from '../../shared/phone.ts';
import { all, get, insert, run, tx } from '../db/core.ts';
import type { Db } from '../db/core.ts';
import { GatewayError, type Gateway } from '../gateway/client.ts';
import { SCENARIOS } from '../gateway/simulator.ts';
import { conflict, forbidden, notFound, tooMany, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { recordPayment } from './ledger.ts';
import { feePositions, itemPositions, loadPlan, totalsOf, creditBalance } from './plans.ts';
import { assertPlan } from './scope.ts';

export type Gateways = Partial<Record<ProviderId, Gateway>>;
export type RequestStatus = 'creating' | GatewayStatus;

export interface PayRequestRow {
  id: string;
  plan_id: number;
  amount_kes: number;
  provider: ProviderId;
  idem_key: string;
  gateway_payment_id: string | null;
  status: RequestStatus;
  flags: string;
  result_desc: string;
  receipt: string | null;
  payment_id: number | null;
  phone_masked: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  last_polled_at: number;
}

export interface PayRequestView {
  id: string;
  planId: number;
  provider: ProviderId;
  /** What the person asked to pay, and what the gateway was actually asked to charge. */
  amountKes: number;
  chargedKes: number;
  status: RequestStatus;
  phoneMasked: string | null;
  flags: string[];
  /** One sentence for a person: what is happening and what to do next. */
  message: string;
  paymentId: number | null;
  receiptNo: string | null;
  mpesaReceipt: string | null;
  expiresAt: number;
  /** True once a late or unclear result means a person has to look at it. */
  needsPerson: boolean;
  /** True for a sandbox payment: a KES 1 test that touches no balance. */
  isTest: boolean;
  retryAfterSeconds?: number;
}

/** How long after the gateway's deadline we keep asking, in case a late success moves it to review. */
export const LATE_WATCH_MS = 45_000;
const MIN_POLL_GAP_MS = 800;

const FAIL_COPY: Record<'failed' | 'cancelled' | 'timed_out', string> = {
  failed: 'M-Pesa did not complete this payment, so nothing was charged. You can try again.',
  cancelled: 'The prompt was cancelled on the phone, so nothing was charged. You can try again.',
  timed_out:
    'No answer came before the deadline, so nothing was recorded. If money left your M-Pesa, show the shop the M-Pesa message and do not pay twice.',
};

const chargeFor = (provider: ProviderId, amount: number): number =>
  provider === 'sandbox' ? SANDBOX_CHARGE_KES : amount;

function messageFor(r: PayRequestRow, flags: string[]): string {
  switch (r.status) {
    case 'creating':
      return 'Sending the request. If this stays here, press Try again: you will not be charged twice.';
    case 'pending':
      return 'Check the phone for the M-Pesa prompt and enter the PIN. After you approve, we confirm it with M-Pesa. That can take up to 30 seconds, and nothing is marked paid until then.';
    case 'succeeded':
      return r.provider === 'sandbox'
        ? 'The KES 1 test payment succeeded. It is kept out of the plan balance.'
        : 'Paid. The payment has been recorded and applied to the plan.';
    case 'needs_review':
      return `A person needs to look at this. ${reviewAdvice(flags).why} Nothing has been applied yet.`;
    default:
      return FAIL_COPY[r.status];
  }
}

function view(
  db: Db,
  r: PayRequestRow,
  extra: { retryAfterSeconds?: number } = {},
): PayRequestView {
  const flags = JSON.parse(r.flags) as string[];
  const pay =
    r.payment_id === null
      ? null
      : get<{ no: number; series: string; mpesa_receipt: string | null }>(
          db,
          `SELECT rc.no, rc.series, p.mpesa_receipt FROM payments p JOIN receipts rc ON rc.payment_id = p.id WHERE p.id = ?`,
          r.payment_id,
        );
  return {
    id: r.id,
    planId: r.plan_id,
    provider: r.provider,
    amountKes: r.amount_kes,
    chargedKes: chargeFor(r.provider, r.amount_kes),
    status: r.status,
    phoneMasked: r.phone_masked,
    flags,
    message:
      messageFor(r, flags) +
      (describeFlags(flags).length && r.status !== 'needs_review'
        ? ` ${describeFlags(flags).join(' ')}`
        : ''),
    paymentId: r.payment_id,
    receiptNo: pay ? `${pay.series}-${String(pay.no).padStart(6, '0')}` : null,
    mpesaReceipt: pay?.mpesa_receipt ?? r.receipt,
    expiresAt: r.expires_at,
    needsPerson: r.status === 'needs_review',
    isTest: r.provider === 'sandbox',
    ...extra,
  };
}

const rowById = (db: Db, id: string): PayRequestRow | undefined =>
  get<PayRequestRow>(db, 'SELECT * FROM payment_requests WHERE id = ?', id);

export interface CreateInput {
  planId: number;
  amountKes: number;
  phone: string;
  provider: ProviderId;
  scenario?: string;
  idempotencyKey: string;
  /** The person ticked "this sends a real prompt". Never stored. */
  sandboxAcknowledged?: boolean;
}

const sourceRefFor = (provider: ProviderId, gatewayId: string) => `gw:${provider}:${gatewayId}`;

/**
 * Start a payment. The request row, with its idempotency key, is written and committed BEFORE the gateway
 * is called, so a reload, a double tap or a dropped connection can only ever retry the same payment, never
 * create a second one. Nothing is recorded as paid here: only `refresh` does that, and only when the
 * gateway itself says `succeeded`. The reference sent is the plan code and the next instalment ("P0007-I03-2"),
 * never a name or a product.
 */
export async function createPayRequest(
  ctx: Ctx,
  gateways: Gateways,
  allowScenarios: boolean,
  input: CreateInput,
): Promise<PayRequestView> {
  assertPlan(ctx, input.planId);
  if (ctx.actor.role === 'viewer') throw forbidden('Your role cannot start a payment.');
  const gw = gateways[input.provider];
  if (!gw) throw unprocessable('That way of paying is not available here.', 'provider');

  const existing = get<PayRequestRow>(
    ctx.db,
    'SELECT * FROM payment_requests WHERE idem_key = ?',
    input.idempotencyKey,
  );
  let row: PayRequestRow;
  if (existing) {
    if (
      existing.plan_id !== input.planId ||
      existing.amount_kes !== input.amountKes ||
      existing.provider !== input.provider
    )
      throw conflict(
        'That idempotency key was already used for a different payment.',
        'idempotency_conflict',
      );
    row = existing;
    if (row.status !== 'creating') return view(ctx.db, row);
  } else {
    const phone = normalisePhone(input.phone);
    if (!phone) throw unprocessable('Enter a Safaricom number like 0712 345 678.', 'phone');
    if (input.provider === 'sandbox' && input.sandboxAcknowledged !== true)
      throw unprocessable(
        'Tick the box to confirm you understand this sends a real prompt.',
        'sandboxAcknowledged',
        'acknowledgement_required',
      );
    if (
      input.scenario !== undefined &&
      (!allowScenarios ||
        input.provider === 'sandbox' ||
        !(SCENARIOS as readonly string[]).includes(input.scenario))
    )
      throw unprocessable('That test outcome is not available.', 'scenario');
    const plan = loadPlan(ctx.db, input.planId);
    if (plan.status !== 'active' && plan.status !== 'defaulted')
      throw conflict('Nothing can be paid on this plan.', 'nothing_owed');
    const items = itemPositions(ctx.db, plan.id);
    const owed = totalsOf(
      plan,
      items,
      feePositions(ctx.db, plan.id),
      creditBalance(ctx.db, plan.id),
    ).outstandingKes;
    if (owed <= 0) throw conflict('Nothing is owed on this plan right now.', 'nothing_owed');
    if (!Number.isSafeInteger(input.amountKes) || input.amountKes < 1 || input.amountKes > owed)
      throw unprocessable(
        `Enter a whole amount from KES 1 up to ${formatKes(owed)}, which is what is owed.`,
        'amount',
      );
    if (input.provider === 'gateway' && input.amountKes > MOCK_GATEWAY_CAP_KES)
      throw unprocessable(
        `The mock gateway accepts up to ${formatKes(MOCK_GATEWAY_CAP_KES)} a payment. Use the in-browser simulator for a larger amount, or pay part now and the rest later.`,
        'amount',
        'over_cap',
      );
    const open = get<{ id: string }>(
      ctx.db,
      `SELECT id FROM payment_requests WHERE plan_id = ? AND status IN ('creating','pending')`,
      input.planId,
    );
    if (open)
      throw conflict(
        'A payment for this plan is already waiting for an answer. Wait for it to finish first.',
        'request_in_flight',
      );
    const now = ctx.now();
    const nextItem = items.find((i) => i.outstandingKes > 0);
    const attempt =
      (get<{ n: number }>(
        ctx.db,
        'SELECT COUNT(*) AS n FROM payment_requests WHERE plan_id = ?',
        plan.id,
      )?.n ?? 0) + 1;
    const id = `${plan.code}-I${String(nextItem?.seq ?? 0).padStart(2, '0')}-${attempt}`;
    tx(ctx.db, () => {
      insert(
        ctx.db,
        `INSERT INTO payment_requests (id, plan_id, amount_kes, provider, idem_key, status, phone_masked, requested_by, created_at, updated_at, expires_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        input.planId,
        input.amountKes,
        input.provider,
        input.idempotencyKey,
        'creating',
        maskPhone(phone),
        ctx.actor.id,
        now,
        now,
        now + 150_000,
      );
      audit(ctx, 'pay.request', 'payment_request', id, {
        planId: input.planId,
        amount: input.amountKes,
        provider: input.provider,
      });
    });
    row = rowById(ctx.db, id) as PayRequestRow;
    // The phone is held only in this call; it is sent to the gateway and not stored.
    return send(ctx, gw, row, phone, input.scenario);
  }
  const phone = normalisePhone(input.phone);
  if (!phone) throw unprocessable('Enter the number again to retry.', 'phone');
  return send(ctx, gw, row, phone, input.scenario);
}

async function send(
  ctx: Ctx,
  gw: Gateway,
  row: PayRequestRow,
  phone: string,
  scenario: string | undefined,
): Promise<PayRequestView> {
  try {
    const { payment } = await gw.createPayment(
      {
        amount: chargeFor(row.provider, row.amount_kes),
        phone,
        reference: row.id,
        description: 'Instalment',
        ...(scenario && row.provider !== 'sandbox' ? { scenario } : {}),
      },
      row.idem_key,
    );
    return apply(ctx, row, payment);
  } catch (err) {
    if (!(err instanceof GatewayError)) throw err;
    // We do not know whether the payment exists. Keep the row as `creating`; a retry reuses the key.
    if (err.unknownOutcome) return view(ctx.db, rowById(ctx.db, row.id) as PayRequestRow);
    run(
      ctx.db,
      `UPDATE payment_requests SET status = ?, result_desc = ?, updated_at = ? WHERE id = ?`,
      'failed',
      err.message.slice(0, 200),
      ctx.now(),
      row.id,
    );
    if (err.status === 429)
      throw tooMany(
        'The gateway is limiting requests right now. Nothing was charged. Wait a moment and try again.',
        err.retryAfterSeconds ?? 30,
      );
    if (err.code === 'amount_exceeds_key_cap')
      throw unprocessable(
        'That amount is over this gateway’s limit for the demo. Nothing was charged.',
        'amount',
        'over_cap',
      );
    if (err.code === 'phone_not_approved')
      throw unprocessable(
        'This gateway only accepts approved phone numbers. Nothing was charged.',
        'phone',
        'phone_not_approved',
      );
    throw unprocessable(
      `The gateway did not accept the request, so nothing was charged. ${err.message}`,
      err.field,
      'rejected',
    );
  }
}

/** Update our row from the gateway's payment and, only when the gateway says succeeded, record the money. */
function apply(ctx: Ctx, row: PayRequestRow, p: GatewayPayment): PayRequestView {
  return tx(ctx.db, () => {
    const fresh = rowById(ctx.db, row.id) as PayRequestRow;
    let status: RequestStatus = p.status;
    let flags = [...p.flags];
    let paymentId = fresh.payment_id;
    const expected = chargeFor(fresh.provider, fresh.amount_kes);
    if (p.status === 'succeeded') {
      if (p.amount !== expected || p.reference !== fresh.id) {
        // The success does not describe this request. Never apply it; hand it to a person.
        status = 'needs_review';
        flags = [...flags, 'amount_mismatch'];
      } else if (paymentId === null) {
        const r = recordPayment(ctx, {
          planId: fresh.plan_id,
          amountKes: expected,
          method: fresh.provider === 'sandbox' ? 'sandbox_test' : 'mpesa_prompt',
          sourceRef: sourceRefFor(fresh.provider, p.id),
          mpesaReceipt: p.mpesa_receipt ?? null,
          payerMasked: p.phone_masked,
          note:
            fresh.provider === 'sandbox'
              ? 'Safaricom sandbox KES 1 test charge'
              : `Prompt ${fresh.id}`,
        });
        paymentId = r.paymentId;
      }
    }
    run(
      ctx.db,
      `UPDATE payment_requests SET gateway_payment_id = ?, status = ?, flags = ?, result_desc = ?, receipt = ?, payment_id = ?, updated_at = ?, last_polled_at = ?, expires_at = ? WHERE id = ?`,
      p.id,
      status,
      JSON.stringify(flags),
      (p.result_desc ?? '').slice(0, 200),
      p.mpesa_receipt ?? null,
      paymentId,
      ctx.now(),
      ctx.now(),
      Date.parse(p.expires_at) || fresh.expires_at,
      fresh.id,
    );
    const exceptionRef = `gwx:${fresh.provider}:${p.id}`;
    if (
      status === 'needs_review' &&
      !get(ctx.db, 'SELECT id FROM exceptions WHERE source_ref = ?', exceptionRef)
    ) {
      insert(
        ctx.db,
        `INSERT INTO exceptions (kind, plan_id, source_ref, mpesa_receipt, amount_kes, raised_at, phone_masked, details)
         VALUES (?,?,?,?,?,?,?,?)`,
        'gateway_review',
        fresh.plan_id,
        exceptionRef,
        p.mpesa_receipt ?? null,
        expected,
        ctx.now(),
        fresh.phone_masked,
        `Prompt ${fresh.id}. ${describeFlags(flags).join(' ')}`,
      );
      audit(ctx, 'pay.needs_review', 'payment_request', fresh.id, { flags });
    }
    return view(ctx.db, rowById(ctx.db, fresh.id) as PayRequestRow);
  });
}

/**
 * Ask the gateway where a payment stands. Safe to call as often as a poll loop likes: calls closer than a
 * second return the stored state, a settled payment is never asked about again, and a repeat of a success
 * records nothing twice.
 */
export async function refreshPayRequest(
  ctx: Ctx,
  gateways: Gateways,
  id: string,
): Promise<PayRequestView> {
  const row = rowById(ctx.db, id);
  if (!row) throw notFound('We could not find that payment.');
  assertPlan(ctx, row.plan_id);
  const settled =
    row.status === 'succeeded' || row.status === 'failed' || row.status === 'cancelled';
  const lateWatch = row.status === 'timed_out' && ctx.now() < row.expires_at + LATE_WATCH_MS;
  if (
    settled ||
    (row.status === 'timed_out' && !lateWatch) ||
    row.status === 'needs_review' ||
    row.status === 'creating' ||
    !row.gateway_payment_id
  )
    return view(ctx.db, row);
  if (ctx.now() - row.last_polled_at < MIN_POLL_GAP_MS) return view(ctx.db, row);
  const gw = gateways[row.provider];
  if (!gw) return view(ctx.db, row);
  try {
    return apply(ctx, row, await gw.getPayment(row.gateway_payment_id));
  } catch (err) {
    if (err instanceof GatewayError) {
      run(ctx.db, 'UPDATE payment_requests SET last_polled_at = ? WHERE id = ?', ctx.now(), id);
      return view(
        ctx.db,
        rowById(ctx.db, id) as PayRequestRow,
        err.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: err.retryAfterSeconds },
      );
    }
    throw err;
  }
}

/** A plan's own requests, newest first, so a reload can resume a payment in flight. */
export function listPayRequests(ctx: Ctx, planId: number): PayRequestView[] {
  assertPlan(ctx, planId);
  return all<PayRequestRow>(
    ctx.db,
    'SELECT * FROM payment_requests WHERE plan_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20',
    planId,
  ).map((r) => view(ctx.db, r));
}
