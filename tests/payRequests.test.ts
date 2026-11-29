import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { all, get } from '../server/db/core.ts';
import { verifyBooks } from '../server/domain/books.ts';
import type { Actor } from '../server/domain/context.ts';
import { creditBalance, itemPositions, loadPlan } from '../server/domain/plans.ts';
import {
  createPayRequest,
  listPayRequests,
  refreshPayRequest,
  type Gateways,
} from '../server/domain/payRequests.ts';
import { listExceptions, resolveException } from '../server/domain/reports.ts';
import { GatewayError, type Gateway } from '../server/gateway/client.ts';
import { createSimulator } from '../server/gateway/simulator.ts';
import type { GatewayPayment } from '../shared/gateway.ts';
import { makePlan, openTestDb, seedWorld } from './helpers.ts';

async function setup() {
  const db = await openTestDb();
  const w = await seedWorld(db);
  const { planId } = await makePlan(w);
  const customer: Actor = {
    id: 9,
    name: 'Test Customer',
    role: 'customer',
    customerId: w.customerId,
  };
  const ctx = { ...w.ctx, actor: customer };
  const sim = createSimulator({ now: ctx.now });
  const gateways: Gateways = {
    simulator: sim,
    gateway: createSimulator({ now: ctx.now, cap: 1_000 }),
    sandbox: createSimulator({ now: ctx.now, cap: 100 }),
  };
  const pay = (over: Partial<Parameters<typeof createPayRequest>[3]> = {}) =>
    createPayRequest(ctx, gateways, true, {
      planId,
      amountKes: 3_600,
      phone: '0712 000 111',
      provider: 'simulator',
      idempotencyKey: 'key-0001-abcd',
      ...over,
    });
  const paid = () => itemPositions(db, planId).reduce((s, i) => s + i.paidKes, 0);
  return { db, w, ctx, planId, sim, gateways, pay, paid };
}

describe('paying the deposit and instalments by prompt', () => {
  it('KES 3,600 deposit: confirming first, paid only after the gateway says succeeded, receipt numbered', async () => {
    const { db, ctx, gateways, pay, paid } = await setup();
    const started = await pay();
    assert.equal(started.status, 'pending');
    assert.match(started.message, /nothing is marked paid until then/);
    assert.match(
      started.id,
      /^P0001-I00-1$/,
      'the reference is a plan and instalment id, never a name or a product',
    );
    assert.equal(paid(), 0);
    ctx.clock.advance(2_000);
    assert.equal((await refreshPayRequest(ctx, gateways, started.id)).status, 'pending');
    assert.equal(paid(), 0);
    ctx.clock.advance(5_000);
    const done = await refreshPayRequest(ctx, gateways, started.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.receiptNo, 'R-000001');
    assert.equal(paid(), 3_600);
    assert.deepEqual(verifyBooks(db).problems, []);
  });

  it('a double submit with the same key creates one request and one gateway payment', async () => {
    const { sim, db, pay } = await setup();
    const [a, b] = await Promise.all([pay(), pay()]);
    assert.equal(a.id, b.id);
    assert.equal(sim.state().payments.length, 1);
    assert.equal(all(db, 'SELECT id FROM payment_requests').length, 1);
  });

  it('the same key for a different amount is refused', async () => {
    const { pay } = await setup();
    await pay();
    await assert.rejects(pay({ amountKes: 3_000 }), /different payment/);
  });

  it('polling after success twice, and many times concurrently, records exactly one payment', async () => {
    const { db, ctx, gateways, pay } = await setup();
    const r = await pay();
    ctx.clock.advance(6_000);
    await Promise.all([1, 2, 3, 4].map(() => refreshPayRequest(ctx, gateways, r.id)));
    ctx.clock.advance(2_000);
    await refreshPayRequest(ctx, gateways, r.id);
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 1);
  });

  it('a reload mid-payment resumes: the pending request is listed and carries on to paid', async () => {
    const { ctx, planId, gateways, pay, paid } = await setup();
    const r = await pay();
    const resumed = listPayRequests(ctx, planId)[0]!;
    assert.equal(resumed.id, r.id);
    assert.equal(resumed.status, 'pending');
    ctx.clock.advance(6_000);
    assert.equal((await refreshPayRequest(ctx, gateways, resumed.id)).status, 'succeeded');
    assert.equal(paid(), 3_600);
  });

  for (const [scenario, status] of [
    ['insufficient_funds', 'failed'],
    ['wrong_pin', 'failed'],
    ['cancelled_by_user', 'cancelled'],
  ] as const) {
    it(`${scenario} ends as ${status} and records no money`, async () => {
      const { db, ctx, gateways, pay } = await setup();
      const r = await pay({ scenario });
      ctx.clock.advance(5_000);
      const done = await refreshPayRequest(ctx, gateways, r.id);
      assert.equal(done.status, status);
      assert.match(done.message, /nothing was charged/);
      assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 0);
    });
  }

  it('no answer by the deadline times out and records nothing; the customer may try again', async () => {
    const { db, ctx, gateways, pay } = await setup();
    const r = await pay({ scenario: 'timeout_no_callback' });
    ctx.clock.advance(91_000);
    assert.equal((await refreshPayRequest(ctx, gateways, r.id)).status, 'timed_out');
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 0);
    const again = await pay({ idempotencyKey: 'key-retry-0001' });
    assert.equal(again.id, 'P0001-I00-2');
  });

  it('a late success is never applied: it waits in the exceptions queue until a person decides', async () => {
    const { db, w, ctx, planId, gateways, pay, paid } = await setup();
    const r = await pay({ scenario: 'late_success' });
    ctx.clock.advance(91_000);
    assert.equal((await refreshPayRequest(ctx, gateways, r.id)).status, 'timed_out');
    ctx.clock.advance(15_000);
    const review = await refreshPayRequest(ctx, gateways, r.id);
    assert.equal(review.status, 'needs_review');
    assert.equal(review.needsPerson, true);
    assert.equal(paid(), 0);
    const ex = listExceptions(w.ctx);
    assert.equal(ex.length, 1);
    assert.equal(ex[0]?.kind, 'gateway_review');
    assert.match(ex[0]!.why, /after the gateway had stopped waiting/);
    ctx.clock.advance(2_000);
    await refreshPayRequest(ctx, gateways, r.id);
    assert.equal(listExceptions(w.ctx).length, 1, 'asking again does not raise a second exception');
    resolveException(w.ctx, ex[0]!.id, 'apply', 'Seen in the M-Pesa statement');
    assert.equal(paid(), 3_600);
    assert.throws(() => resolveException(w.ctx, ex[0]!.id, 'apply', 'twice'), {
      code: 'already_resolved',
    });
    assert.equal(loadPlan(db, planId).status, 'active');
    assert.deepEqual(verifyBooks(db).problems, []);
  });

  it('a person can dismiss a held payment with a note, and nothing is applied', async () => {
    const { w, ctx, gateways, pay, paid } = await setup();
    const r = await pay({ scenario: 'callback_then_query_disagree' });
    ctx.clock.advance(5_000);
    assert.equal((await refreshPayRequest(ctx, gateways, r.id)).status, 'needs_review');
    const ex = listExceptions(w.ctx)[0]!;
    resolveException(w.ctx, ex.id, 'dismiss', 'No such payment in the statement');
    assert.equal(paid(), 0);
    assert.equal(listExceptions(w.ctx, 'open').length, 0);
  });

  it('a success that arrives after the plan is complete is held as a credit and raised to the owner', async () => {
    const { db, w, ctx, planId, gateways, pay } = await setup();
    const first = await pay({ scenario: 'late_success' });
    ctx.clock.advance(120_000);
    await refreshPayRequest(ctx, gateways, first.id); // timed out
    // the customer pays everything by another prompt in the meantime
    ctx.clock.advance(1_000);
    const all18 = await pay({ idempotencyKey: 'key-full-0001', amountKes: 18_600 });
    ctx.clock.advance(6_000);
    await refreshPayRequest(ctx, gateways, all18.id);
    assert.equal(loadPlan(db, planId).status, 'completed');
    ctx.clock.advance(50_000);
    await refreshPayRequest(ctx, gateways, first.id); // the late success is now flagged
    const ex = listExceptions(w.ctx, 'open');
    const review = ex.find((e) => e.kind === 'gateway_review')!;
    resolveException(w.ctx, review.id, 'apply', 'Customer confirms they paid twice');
    assert.equal(creditBalance(db, planId), 3_600);
    assert.ok(listExceptions(w.ctx, 'open').some((e) => e.kind === 'credit_held'));
    assert.deepEqual(verifyBooks(db).problems, []);
  });

  it('a success with the wrong amount is refused as a mismatch, not applied', async () => {
    const { ctx, planId, paid } = await setup();
    const liar: Gateway = {
      config: async () => ({
        mode: 'x',
        currency: 'KES',
        limits: { amount_min: 1, amount_max: 1, publishable_key_max_amount: 1 },
        scenarios: [],
        moves_real_money: false,
      }),
      createPayment: async (input) => ({
        payment: payment({ amount: input.amount + 500, reference: input.reference }),
        replayed: false,
      }),
      getPayment: async () => payment({}),
    };
    const out = await createPayRequest(ctx, { simulator: liar }, false, {
      planId,
      amountKes: 3_600,
      phone: '0712000111',
      provider: 'simulator',
      idempotencyKey: 'key-liar-0001',
    });
    assert.equal(out.status, 'needs_review');
    assert.ok(out.flags.includes('amount_mismatch'));
    assert.equal(paid(), 0);
  });

  it('a dropped connection leaves the request as creating, and a retry with the same key cannot charge twice', async () => {
    const { db, ctx, planId, sim } = await setup();
    let calls = 0;
    const flaky: Gateway = {
      config: sim.config,
      getPayment: sim.getPayment,
      createPayment: async (input, key) => {
        calls += 1;
        const result = await sim.createPayment(input, key); // the gateway did get it...
        if (calls === 1) throw new GatewayError(0, 'gateway_unreachable', 'down'); // ...but the answer was lost
        return result;
      },
    };
    const input = {
      planId,
      amountKes: 3_600,
      phone: '0712000111',
      provider: 'simulator' as const,
      idempotencyKey: 'key-flaky-0001',
    };
    const first = await createPayRequest(ctx, { simulator: flaky }, false, input);
    assert.equal(first.status, 'creating');
    const retry = await createPayRequest(ctx, { simulator: flaky }, false, input);
    assert.equal(retry.id, first.id);
    assert.equal(retry.status, 'pending');
    assert.equal(sim.state().payments.length, 1);
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payment_requests')?.n, 1);
  });

  it('refuses a second prompt while one is waiting, an amount above what is owed, and a bad number', async () => {
    const { pay } = await setup();
    await assert.rejects(
      pay({ amountKes: 20_000, idempotencyKey: 'key-over-0001' }),
      /up to KES 18,600/,
    );
    await assert.rejects(
      pay({ phone: '12345', idempotencyKey: 'key-bad-00001' }),
      /Safaricom number/,
    );
    await pay();
    await assert.rejects(pay({ idempotencyKey: 'key-second-001' }), /already waiting/);
  });

  it('the mock gateway refuses over its KES 1,000 cap with a plain message and sends nothing', async () => {
    const { pay, gateways } = await setup();
    await assert.rejects(
      pay({ provider: 'gateway', idempotencyKey: 'key-cap-00001' }),
      /accepts up to KES 1,000/,
    );
    assert.equal(
      (gateways.gateway as ReturnType<typeof createSimulator>).state().payments.length,
      0,
    );
    const part = await pay({
      provider: 'gateway',
      amountKes: 1_000,
      idempotencyKey: 'key-cap-00002',
    });
    assert.equal(part.status, 'pending');
  });

  it('the sandbox needs the acknowledgement, never remembers it, charges a flat KES 1, and stays out of balances', async () => {
    const { db, ctx, planId, gateways, pay, paid } = await setup();
    await assert.rejects(
      pay({ provider: 'sandbox', idempotencyKey: 'key-sbx-00001' }),
      /real prompt/,
    );
    const r = await pay({
      provider: 'sandbox',
      sandboxAcknowledged: true,
      idempotencyKey: 'key-sbx-00002',
      amountKes: 3_600,
    });
    assert.equal(r.chargedKes, 1);
    assert.equal(r.isTest, true);
    ctx.clock.advance(5_000);
    const done = await refreshPayRequest(ctx, gateways, r.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.receiptNo, 'T-000001');
    assert.match(done.message, /kept out of the plan balance/);
    assert.equal(paid(), 0, 'a test charge never reduces what is owed');
    assert.equal(creditBalance(db, planId), 0);
    assert.equal(
      all(db, `SELECT * FROM audit_log WHERE detail LIKE '%sandboxAcknowledged%'`).length,
      0,
    );
    assert.deepEqual(verifyBooks(db).problems, []);
  });

  it('scenarios are refused when not allowed', async () => {
    const { ctx, planId, gateways } = await setup();
    await assert.rejects(
      createPayRequest(ctx, gateways, false, {
        planId,
        amountKes: 100,
        phone: '0712000111',
        provider: 'simulator',
        scenario: 'wrong_pin',
        idempotencyKey: 'key-scn-00001',
      }),
      /not available/,
    );
  });

  it('a customer cannot pay or look at another customer’s plan, and a viewer cannot start a payment', async () => {
    const { db, w, ctx, gateways } = await setup();
    const { createCustomer } = await import('../server/domain/setup.ts');
    const otherCustomer = await createCustomer(w.ctx, 'test-phone-key-not-a-secret', {
      name: 'Other Person',
      phone: '0700000555',
    });
    const other = await makePlan(w, { customerId: otherCustomer, phone: '0700000555' });
    await assert.rejects(
      createPayRequest(ctx, gateways, true, {
        planId: other.planId,
        amountKes: 100,
        phone: '0712000111',
        provider: 'simulator',
        idempotencyKey: 'key-other-0001',
      }),
      /could not find/,
    );
    assert.throws(() => listPayRequests(ctx, other.planId), /could not find/);
    const viewer: Actor = { id: 7, name: 'V', role: 'viewer', customerId: null };
    await assert.rejects(
      createPayRequest({ ...w.ctx, actor: viewer }, gateways, true, {
        planId: other.planId,
        amountKes: 100,
        phone: '0712000111',
        provider: 'simulator',
        idempotencyKey: 'key-view-00001',
      }),
      /cannot start a payment/,
    );
    assert.equal(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM payments')?.n, 0);
  });

  it('an attendant at the counter can start the deposit prompt for the customer', async () => {
    const { w, planId, gateways } = await setup();
    const r = await createPayRequest({ ...w.ctx }, gateways, true, {
      planId,
      amountKes: 3_600,
      phone: '0712000111',
      provider: 'simulator',
      idempotencyKey: 'key-counter-01',
    });
    assert.equal(r.status, 'pending');
  });
});

function payment(over: Partial<GatewayPayment>): GatewayPayment {
  return {
    id: 'pay_liar0001',
    reference: 'x',
    amount: 3_600,
    currency: 'KES',
    phone_masked: '2547****111',
    status: 'succeeded',
    mpesa_receipt: 'MOCKLIAR01',
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString(),
    expires_at: new Date(90_000).toISOString(),
    flags: [],
    ...over,
  };
}
