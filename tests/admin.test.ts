import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createUser, resetPin, setUserActive } from '../server/auth.ts';
import { get, scalar } from '../server/db/core.ts';
import { validateTemplate, saveTemplate } from '../server/domain/setup.ts';
import { ctxFor, fixedClock, OWNER } from './helpers.ts';
import { PIN, rig, TEST_CONFIG } from './httpHelpers.ts';

const goodTemplate = {
  name: 'Quick plan',
  depositPercent: 30,
  instalments: 4,
  frequency: 'weekly',
  graceDays: 2,
  planFeeKes: 200,
  lateFeeFlatKes: 50,
  lateFeeCapInstalmentKes: 50,
  lateFeeCapTotalKes: 150,
  releaseRule: 'deposit',
  active: true,
};

describe('shop set-up through the API (owner only)', () => {
  it('the owner edits the shop, products and templates; plans already agreed are not touched', async () => {
    const r = await rig();
    const owner = await r.client('owner');
    const q = await owner.post('/api/plans/quote', {
      customerId: r.world.customerId,
      productId: r.world.productId,
      templateId: r.world.templateId,
    });
    const created = await owner.post('/api/plans', {
      customerId: r.world.customerId,
      productId: r.world.productId,
      templateId: r.world.templateId,
      summaryHash: q.body.data.summaryHash,
      confirmPhone: '0700000101',
    });
    const planId = created.body.data.planId;

    assert.equal(
      (
        await owner.put('/api/shop', {
          name: 'Renamed Shop',
          place: 'Kisumu',
          excessMode: 'credit',
          waiveFeeOnSettle: true,
        })
      ).body.data.name,
      'Renamed Shop',
    );
    assert.equal(
      (
        await owner.put(`/api/products/${r.world.productId}`, {
          name: 'Test phone',
          cashPriceKes: 20_000,
          active: true,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await owner.put(`/api/templates/${r.world.templateId}`, {
          ...goodTemplate,
          name: 'Changed',
        })
      ).status,
      200,
    );
    const detail = await owner.get(`/api/plans/${planId}`);
    assert.equal(detail.body.data.terms.cashPriceKes, 18_000, 'the agreed price is frozen');
    assert.equal(
      detail.body.data.terms.excessMode,
      'reduce_final',
      'the agreed excess rule is frozen',
    );
    assert.equal(detail.body.data.terms.templateName, '20% over 6 weeks');

    const newT = await owner.post('/api/templates', goodTemplate);
    assert.equal(newT.status, 201);
    const newP = await owner.post('/api/products', { name: 'Radio', cashPriceKes: 3_000 });
    assert.equal(newP.status, 201);
    assert.equal((await owner.get('/api/products')).body.data.length, 2);
    assert.equal((await owner.get('/api/templates')).body.data.length, 2);
    assert.equal((await owner.get('/api/shop')).body.data.excessMode, 'credit');
    assert.equal(
      (await owner.put('/api/products/999', { name: 'Nope', cashPriceKes: 10 })).status,
      404,
    );
    assert.equal((await owner.put('/api/templates/999', goodTemplate)).status, 404);
    assert.equal(
      scalar(
        r.db,
        `SELECT COUNT(*) FROM audit_log WHERE action LIKE 'template.%' OR action LIKE 'product.%' OR action = 'shop.update'`,
        [],
        0,
      ),
      8,
    );
  });

  it('refuses a template whose rule is unfair or incomplete, naming the field', async () => {
    const r = await rig();
    const owner = await r.client('owner');
    for (const [bad, field] of [
      [{ depositPercent: 3 }, 'depositPercent'],
      [{ instalments: 1 }, 'instalments'],
      [{ lateFeeCapInstalmentKes: 0 }, 'lateFeeFlatKes'],
      [{ lateFeeCapTotalKes: 10 }, 'lateFeeFlatKes'],
      [{ graceDays: 15 }, 'graceDays'],
      [{ lateFeeFlatKes: 10.5 }, 'lateFeeFlatKes'],
    ] as const) {
      const res = await owner.post('/api/templates', { ...goodTemplate, ...bad });
      assert.equal(res.status, 400 === res.status ? 400 : 422, JSON.stringify(bad));
      assert.equal(res.body.error.field, field, JSON.stringify(bad));
    }
    assert.ok(validateTemplate({ ...goodTemplate, frequency: 'daily' } as never));
    assert.ok(validateTemplate({ ...goodTemplate, releaseRule: 'never' } as never));
    assert.throws(
      () =>
        saveTemplate(ctxFor(r.db, fixedClock(), OWNER), null, {
          ...goodTemplate,
          depositPercent: 1,
        } as never),
      { field: 'depositPercent' },
    );
  });

  it('a duplicate customer phone through the API is a 409 that names the existing customer', async () => {
    const r = await rig();
    const a = await r.client('attendant');
    const dup = await a.post('/api/customers', { name: 'New Person', phone: '+254 700 000 101' });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'duplicate_phone');
    assert.match(dup.body.error.message, /Test Customer/);
    assert.equal(
      (await a.post('/api/customers', { name: 'New Person', phone: '12345' })).body.error.field,
      'phone',
    );
    assert.equal((await a.get('/api/customers')).body.data.length, 1);
  });

  it('the owner edits reminder wording; the preview shows placeholders; bad wording is refused beside the field', async () => {
    const r = await rig();
    const owner = await r.client('owner');
    assert.equal(
      (
        await owner.put('/api/reminders/due_soon', {
          text: 'Hi {name}, KES {amount} is due on {due}.',
        })
      ).status,
      200,
    );
    const list = await owner.get('/api/reminders');
    assert.match(list.body.data.templates.due_soon, /^Hi \{name\}/);
    assert.equal((await owner.put('/api/reminders/due_soon', { text: 'tiny' })).status, 422);
    assert.equal(
      (await owner.put('/api/reminders/other', { text: 'Long enough text here.' })).status,
      400,
    );
  });
});

describe('plan reads, calculator, receipts, requests, exceptions, audit, days', () => {
  it('reads every screen’s data after one plan, one payment and one fee', async () => {
    const r = await rig({ demo: true });
    const owner = await r.client('owner');
    const a = await r.client('attendant');
    const customer = await r.client('customer');
    const q = await a.post('/api/plans/quote', {
      customerId: r.world.customerId,
      productId: r.world.productId,
      templateId: r.world.templateId,
    });
    const planId = (
      await a.post('/api/plans', {
        customerId: r.world.customerId,
        productId: r.world.productId,
        templateId: r.world.templateId,
        summaryHash: q.body.data.summaryHash,
        confirmPhone: '0700000101',
      })
    ).body.data.planId;

    const calc = await customer.get(`/api/plans/${planId}/what-if?amount=5000`);
    assert.equal(calc.status, 200);
    assert.deepEqual(
      calc.body.data.lines.map((l: { label: string }) => l.label),
      ['Deposit', 'Instalment 6'],
    );
    assert.equal(calc.body.data.creditKes, 0);
    assert.equal(calc.body.data.outstandingAfterKes, 18_600 - 5_000);
    assert.equal((await customer.get(`/api/plans/${planId}/what-if?amount=0`)).status, 422);
    assert.equal((await customer.get(`/api/plans/${planId}/what-if?amount=abc`)).status, 422);

    const pr = await customer.post('/api/pay/requests', {
      planId,
      amountKes: 3_600,
      phone: '0712000111',
      provider: 'simulator',
    });
    r.clock.advance(6_000);
    const done = await customer.get(`/api/pay/requests/${pr.body.data.id}`);
    assert.equal(done.body.data.status, 'succeeded');
    assert.equal((await customer.get(`/api/pay/requests?planId=${planId}`)).body.data.length, 1);
    assert.deepEqual((await customer.get('/api/pay/options')).body.data.providers.sort(), [
      'gateway',
      'simulator',
    ]);
    await owner.post('/api/demo/clock', { days: 12 });

    const receipt = await owner.get(`/api/payments/${done.body.data.paymentId}/receipt`);
    assert.equal(receipt.body.data.lines[0].label, 'Deposit');
    assert.equal(receipt.body.data.isTest, false);
    assert.equal((await owner.get('/api/payments/999/receipt')).status, 404);

    const ladder = await owner.get(`/api/plans?status=active&q=test`);
    assert.equal(ladder.body.data[0].code, 'P0001');
    assert.equal(ladder.body.data[0].ladder.length, 7);
    assert.equal(
      (await owner.get(`/api/plans?customerId=${r.world.customerId}`)).body.data.length,
      1,
    );
    assert.equal((await owner.get('/api/plans?q=zzz')).body.data.length, 0);

    const fee = (await owner.get(`/api/plans/${planId}`)).body.data.fees[0];
    assert.equal(
      (await owner.post(`/api/fees/${fee.id}/waive`, { reason: 'Customer in hospital' })).body.data
        .waivedKes,
      100,
    );

    const rq = await a.post(`/api/plans/${planId}/requests`, {
      kind: 'early_settlement',
      note: '',
    });
    assert.equal((await owner.get('/api/requests')).body.data[0].id, rq.body.data.id);
    const settle = await owner.post(`/api/requests/${rq.body.data.id}/decide`, {
      approve: true,
      note: '',
    });
    assert.ok(settle.body.data.payKes > 0);
    assert.equal(
      (await customer.get(`/api/plans/${planId}`)).body.data.settlementApproved.payKes,
      settle.body.data.payKes,
    );

    assert.ok((await owner.get('/api/audit')).body.data.length > 5);
    assert.equal((await owner.get('/api/days')).body.data.length, 1);
    assert.equal((await owner.get('/api/reminders')).status, 200);
    assert.equal((await owner.get('/api/exceptions')).body.data.length, 0);
    const defaulted = await owner.post(`/api/plans/${planId}/default`, {
      reason: 'No payment for two weeks, no answer',
    });
    assert.equal(defaulted.status, 200);
    assert.match(
      (await owner.get(`/api/plans/${planId}/handback`)).body.data.lines.join(' '),
      /defaulted/,
    );
    assert.equal((await a.get(`/api/plans/${planId}/handback`)).status, 200);
    assert.equal((await customer.get(`/api/plans/${planId}/handback`)).status, 403);
    const cancel = await owner.post(`/api/plans/${planId}/cancel`, { reason: 'trying' });
    assert.equal(cancel.status, 409);
  });
});

describe('user accounts', () => {
  it('creates, switches off, and resets a PIN; refuses weak PINs, bad names, and switching yourself off', async () => {
    const r = await rig();
    const ctx = ctxFor(r.db, r.clock, { ...OWNER, id: 1 });
    await assert.rejects(
      createUser(ctx, TEST_CONFIG, {
        username: 'x1',
        name: 'X',
        role: 'attendant',
        pin: '123',
        customerId: null,
      }),
      { field: 'pin' },
    );
    await assert.rejects(
      createUser(ctx, TEST_CONFIG, {
        username: 'Bad Name',
        name: 'X',
        role: 'attendant',
        pin: PIN,
        customerId: null,
      }),
      { field: 'username' },
    );
    await assert.rejects(
      createUser(ctx, TEST_CONFIG, {
        username: 'cust2',
        name: 'X',
        role: 'customer',
        pin: PIN,
        customerId: null,
      }),
      { field: 'customerId' },
    );
    await assert.rejects(
      createUser(ctx, TEST_CONFIG, {
        username: 'x1',
        name: 'X',
        role: 'wizard' as never,
        pin: PIN,
        customerId: null,
      }),
      { field: 'role' },
    );
    await assert.rejects(
      createUser(ctx, TEST_CONFIG, {
        username: 'owner',
        name: 'X',
        role: 'attendant',
        pin: PIN,
        customerId: null,
      }),
      { code: 'duplicate_username' },
    );
    const id = await createUser(ctx, TEST_CONFIG, {
      username: 'temp1',
      name: 'Temp',
      role: 'attendant',
      pin: PIN,
      customerId: null,
    });
    const c = await r.client('temp1');
    assert.equal((await c.get('/api/auth/me')).status, 200);
    setUserActive(ctx, id, false);
    assert.equal(
      (await c.get('/api/auth/me')).status,
      401,
      'switching a user off ends their sessions',
    );
    assert.equal((await (await r.client()).signIn('temp1', PIN)).status, 401);
    setUserActive(ctx, id, true);
    await resetPin(ctx, TEST_CONFIG, id, '987654');
    assert.equal((await (await r.client()).signIn('temp1', PIN)).status, 401);
    assert.equal((await (await r.client()).signIn('temp1', '987654')).status, 200);
    assert.throws(() => setUserActive(ctx, 1, false), { code: 'self_deactivate' });
    assert.throws(() => setUserActive(ctx, 999, false), { code: 'not_found' });
    await assert.rejects(resetPin(ctx, TEST_CONFIG, 999, '987654'), { code: 'not_found' });
    await assert.rejects(resetPin(ctx, TEST_CONFIG, id, 'abc'), { field: 'pin' });
    assert.equal(
      get<{ role: string }>(r.db, 'SELECT role FROM users WHERE id = ?', id)?.role,
      'attendant',
    );
  });
});
