import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { all, scalar } from '../server/db/core.ts';
import { Client, PIN, rig } from './httpHelpers.ts';

const planBody = (r: Awaited<ReturnType<typeof rig>>, hash: string) => ({
  customerId: r.world.customerId,
  productId: r.world.productId,
  templateId: r.world.templateId,
  summaryHash: hash,
  confirmPhone: '0700000101',
});

describe('headers and the front door', () => {
  it('every response carries the security headers; API responses are never cached', async () => {
    const r = await rig();
    const res = await (await r.client()).get('/api/health');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.doesNotMatch(
      res.headers.get('content-security-policy') ?? '',
      /unsafe-inline|unsafe-eval(?!')/,
    );
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('strict-transport-security') ?? '', /max-age/);
    assert.match(res.headers.get('permissions-policy') ?? '', /payment=\(\)/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(res.headers.get('x-request-id'));
  });

  it('refuses every protected route without a session', async () => {
    const r = await rig();
    const c = await r.client();
    for (const path of [
      '/api/overview',
      '/api/plans',
      '/api/plans/1',
      '/api/audit',
      '/api/exceptions',
      '/api/pay/options',
    ])
      assert.equal((await c.get(path)).status, 401, path);
  });

  it('the session cookie is HttpOnly, Secure and SameSite=Strict', async () => {
    const r = await rig();
    const res = await (await r.client()).post('/api/auth/login', { username: 'owner', pin: PIN });
    const cookie = res.headers.get('set-cookie') ?? '';
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /Secure/i);
    assert.match(cookie, /SameSite=Strict/i);
  });
});

describe('sign-in', () => {
  it('a wrong PIN and an unknown user give the same answer', async () => {
    const r = await rig();
    const a = await (await r.client()).signIn('owner', '000000');
    const b = await (await r.client()).signIn('nobody', '000000');
    assert.equal(a.status, 401);
    assert.deepEqual(a.body, b.body);
  });

  it('locks after five wrong tries, with a plain message and Retry-After, even for the right PIN', async () => {
    const r = await rig();
    const c = await r.client();
    for (let i = 0; i < 5; i += 1) await c.signIn('attendant', '111111');
    const locked = await c.signIn('attendant', PIN);
    assert.equal(locked.status, 429);
    assert.match(locked.body.error.message, /Wait \d+ seconds/);
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
    r.clock.advance(31_000);
    assert.equal((await c.signIn('attendant', PIN)).status, 200);
  });

  it('a session ends after inactivity, with a message that says why, and after logout', async () => {
    const r = await rig();
    const c = await r.client('owner');
    assert.equal((await c.get('/api/auth/me')).status, 200);
    r.clock.advance(21 * 60_000);
    const gone = await c.get('/api/auth/me');
    assert.equal(gone.status, 401);
    assert.equal(gone.body.error.code, 'session_locked');
    const c2 = await r.client('owner');
    await c2.post('/api/auth/logout', {});
    assert.equal((await c2.get('/api/auth/me')).status, 401);
  });

  it('moving the demo clock forward does not sign anyone out (sessions use real time)', async () => {
    const r = await rig({ demo: true });
    const c = await r.client('owner');
    assert.equal((await c.post('/api/demo/clock', { days: 30 })).status, 200);
    assert.equal((await c.get('/api/auth/me')).status, 200);
  });
});

describe('CSRF, origin, size and idempotency', () => {
  it('refuses a write without the CSRF token, and one from another origin', async () => {
    const r = await rig();
    const c = await r.client('owner');
    const noToken = await c.call(
      'POST',
      '/api/customers',
      { name: 'Abc Def', phone: '0700000300' },
      { 'x-csrf-token': 'wrong-token' },
    );
    assert.equal(noToken.status, 403);
    const cross = await c.call(
      'POST',
      '/api/customers',
      { name: 'Abc Def', phone: '0700000300' },
      { origin: 'https://evil.example' },
    );
    assert.equal(cross.status, 403);
    assert.match(cross.body.error.message, /another site/);
  });

  it('refuses a body over 1 MB and unknown fields, and bad JSON', async () => {
    const r = await rig();
    const c = await r.client('owner');
    assert.equal((await c.call('POST', '/api/customers', 'x'.repeat(1_100_000))).status, 413);
    const unknown = await c.post('/api/customers', {
      name: 'Abc Def',
      phone: '0700000301',
      isOwner: true,
    });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error.message, /Unexpected field/);
    assert.equal((await c.call('POST', '/api/customers', '{not json')).status, 400);
  });

  it('a create without an Idempotency-Key is refused; the same key and body returns the first answer once', async () => {
    const r = await rig();
    const c = await r.client('owner');
    const missing = await c.call(
      'POST',
      '/api/customers',
      { name: 'Abc Def', phone: '0700000302' },
      { 'Idempotency-Key': 'short' },
    );
    assert.equal(missing.status, 400);
    const k = { 'Idempotency-Key': 'create-customer-0001' };
    const a = await c.call('POST', '/api/customers', { name: 'Abc Def', phone: '0700000302' }, k);
    const b = await c.call('POST', '/api/customers', { name: 'Abc Def', phone: '0700000302' }, k);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(b.headers.get('idempotent-replayed'), 'true');
    assert.deepEqual(a.body, b.body);
    const diff = await c.call(
      'POST',
      '/api/customers',
      { name: 'Someone Else', phone: '0700000303' },
      k,
    );
    assert.equal(diff.status, 409);
    assert.equal(diff.body.error.code, 'idempotency_conflict');
    assert.equal(
      scalar(r.db, `SELECT COUNT(*) FROM customers WHERE phone_masked = '2547****302'`, [], 0),
      1,
    );
  });

  it('concurrent double submit of a plan (double tap) creates one plan', async () => {
    const r = await rig();
    const c = await r.client('attendant');
    const q = await c.post('/api/plans/quote', {
      customerId: r.world.customerId,
      productId: r.world.productId,
      templateId: r.world.templateId,
    });
    assert.equal(q.status, 200);
    const k = { 'Idempotency-Key': 'create-plan-0001' };
    const [a, b] = await Promise.all([
      c.call('POST', '/api/plans', planBody(r, q.body.data.summaryHash), k),
      c.call('POST', '/api/plans', planBody(r, q.body.data.summaryHash), k),
    ]);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(a.body.data.planId, b.body.data.planId);
    assert.equal(scalar(r.db, 'SELECT COUNT(*) FROM plans', [], 0), 1);
  });

  it('two attendants confirming the same plan at once: one wins, the second is told it already exists', async () => {
    const r = await rig();
    const a = await r.client('attendant');
    const b = await r.client('owner');
    const q = await a.post('/api/plans/quote', {
      customerId: r.world.customerId,
      productId: r.world.productId,
      templateId: r.world.templateId,
    });
    const [x, y] = await Promise.all([
      a.post('/api/plans', planBody(r, q.body.data.summaryHash)),
      b.post('/api/plans', planBody(r, q.body.data.summaryHash)),
    ]);
    assert.deepEqual([x.status, y.status].sort(), [201, 409]);
    const loser = x.status === 409 ? x : y;
    assert.equal(loser.body.error.code, 'possible_duplicate');
    assert.equal(scalar(r.db, 'SELECT COUNT(*) FROM plans', [], 0), 1);
  });
});

describe('roles are enforced on the server, on every action', () => {
  const owner = ['/api/shop'];
  void owner;

  it('the viewer reads but cannot write anything', async () => {
    const r = await rig();
    const c = await r.client('viewer');
    assert.equal((await c.get('/api/overview')).status, 200);
    assert.equal((await c.get('/api/audit')).status, 200);
    for (const [path, body] of [
      ['/api/customers', { name: 'Abc Def', phone: '0700000310' }],
      ['/api/products', { name: 'Thing', cashPriceKes: 1000 }],
      ['/api/plans', planBody(r, 'x'.repeat(64))],
      ['/api/day/run', {}],
      [
        '/api/pay/requests',
        { planId: 1, amountKes: 100, phone: '0712000111', provider: 'simulator' },
      ],
    ] as const)
      assert.equal((await c.post(path, body)).status, 403, path);
  });

  it('the attendant can create customers and plans but not set up, waive, default, decide, run the day or see the dashboard', async () => {
    const r = await rig();
    const c = await r.client('attendant');
    assert.equal(
      (await c.post('/api/customers', { name: 'Abc Def', phone: '0700000311' })).status,
      201,
    );
    for (const [method, path, body] of [
      ['POST', '/api/products', { name: 'Thing', cashPriceKes: 1000 }],
      ['PUT', '/api/shop', { name: 'X', place: '', excessMode: 'credit', waiveFeeOnSettle: true }],
      ['POST', '/api/fees/1/waive', { reason: 'because' }],
      ['POST', '/api/plans/1/default', { reason: 'a long enough reason' }],
      ['POST', '/api/plans/1/cancel', { reason: 'because' }],
      ['POST', '/api/requests/1/decide', { approve: true }],
      ['POST', '/api/exceptions/1/resolve', { action: 'dismiss', note: 'abc' }],
      ['POST', '/api/day/run', {}],
      ['POST', '/api/demo/clock', { days: 1 }],
      ['PUT', '/api/reminders/overdue', { text: 'Long enough reminder text {name}' }],
      ['GET', '/api/overview', undefined],
      ['GET', '/api/audit', undefined],
      ['GET', '/api/exceptions', undefined],
    ] as const)
      assert.equal((await c.call(method, path, body)).status, 403, `${method} ${path}`);
  });

  it('the customer sees only their own plan: another customer’s plan is “not found”, never “forbidden”', async () => {
    const r = await rig();
    const owner = await r.client('owner');
    const mine = await owner.post('/api/plans', {
      ...planBody(
        r,
        (
          await owner.post('/api/plans/quote', {
            customerId: r.world.customerId,
            productId: r.world.productId,
            templateId: r.world.templateId,
          })
        ).body.data.summaryHash,
      ),
    });
    assert.equal(mine.status, 201);
    const other = await owner.post('/api/customers', { name: 'Other Person', phone: '0700000400' });
    const quoteOther = await owner.post('/api/plans/quote', {
      customerId: other.body.data.id,
      productId: r.world.productId,
      templateId: r.world.templateId,
    });
    const theirs = await owner.post('/api/plans', {
      customerId: other.body.data.id,
      productId: r.world.productId,
      templateId: r.world.templateId,
      summaryHash: quoteOther.body.data.summaryHash,
      confirmPhone: '0700000400',
    });
    assert.equal(theirs.status, 201);
    const c = await r.client('customer');
    assert.equal((await c.get(`/api/plans/${mine.body.data.planId}`)).status, 200);
    const probe = await c.get(`/api/plans/${theirs.body.data.planId}`);
    assert.equal(probe.status, 404);
    assert.equal(
      (await c.get('/api/plans/9999')).body.error.message,
      probe.body.error.message,
      'same answer as a plan that does not exist',
    );
    assert.equal(
      (await c.get(`/api/plans/${theirs.body.data.planId}/what-if?amount=100`)).status,
      404,
    );
    assert.equal((await c.get('/api/plans')).status, 403);
    const mineList = await c.get('/api/me/plans');
    assert.deepEqual(
      mineList.body.data.map((p: { id: number }) => p.id),
      [mine.body.data.planId],
    );
    assert.equal((await c.get('/api/overview')).status, 403);
    assert.equal((await c.get('/api/customers')).status, 403);
    assert.equal((await c.get(`/api/pay/requests?planId=${theirs.body.data.planId}`)).status, 404);
  });
});

describe('the quote is binding, and amounts never come from the client', () => {
  it('a client that sends amounts is refused; a changed price after the quote is “terms changed”', async () => {
    const r = await rig();
    const c = await r.client('attendant');
    const sneaky = await c.post('/api/plans/quote', {
      customerId: r.world.customerId,
      productId: r.world.productId,
      templateId: r.world.templateId,
      cashPriceKes: 1,
    });
    assert.equal(sneaky.status, 400);
    const q = await c.post('/api/plans/quote', {
      customerId: r.world.customerId,
      productId: r.world.productId,
      templateId: r.world.templateId,
    });
    const owner = await r.client('owner');
    await owner.put(`/api/products/${r.world.productId}`, {
      name: 'Test phone',
      cashPriceKes: 15_000,
      active: true,
    });
    const created = await c.post('/api/plans', planBody(r, q.body.data.summaryHash));
    assert.equal(created.status, 409);
    assert.equal(created.body.error.code, 'terms_changed');
    assert.equal(scalar(r.db, 'SELECT COUNT(*) FROM plans', [], 0), 0);
  });
});

describe('errors never leak internals, and the audit log never holds a phone number', () => {
  it('a rule violation is explained in plain words; the audit log has ids and amounts only', async () => {
    const r = await rig();
    const owner = await r.client('owner');
    const q = await owner.post('/api/plans/quote', {
      customerId: r.world.customerId,
      productId: r.world.productId,
      templateId: r.world.templateId,
    });
    await owner.post('/api/plans', planBody(r, q.body.data.summaryHash));
    const log = JSON.stringify(all(r.db, 'SELECT * FROM audit_log'));
    assert.ok(!/0700000101|254700000101/.test(log));
    const missing = await owner.get('/api/plans/abc');
    assert.equal(missing.status, 400);
    assert.doesNotMatch(JSON.stringify(missing.body), /SELECT|\.ts:|node:/);
    const nf = await owner.get('/api/nope');
    assert.equal(nf.status, 404);
  });

  it('the demo clock endpoint does not exist outside demo mode', async () => {
    const r = await rig({ demo: false });
    const owner = await r.client('owner');
    assert.equal((await owner.post('/api/demo/clock', { days: 3 })).status, 404);
  });
});

describe('the whole counter-to-dashboard path over HTTP', () => {
  it('create a plan, pay the deposit, move the clock, see the late fee, approve a reschedule, read the dashboard', async () => {
    const r = await rig({ demo: true });
    const attendant = await r.client('attendant');
    const owner = await r.client('owner');
    const q = await attendant.post('/api/plans/quote', {
      customerId: r.world.customerId,
      productId: r.world.productId,
      templateId: r.world.templateId,
    });
    const plan = await attendant.post('/api/plans', planBody(r, q.body.data.summaryHash));
    const planId = plan.body.data.planId;
    const customer = await r.client('customer');
    const pr = await customer.post('/api/pay/requests', {
      planId,
      amountKes: 3_600,
      phone: '0712 000 111',
      provider: 'simulator',
    });
    assert.equal(pr.status, 202);
    assert.equal(pr.body.data.status, 'pending');
    r.clock.advance(6_000);
    const polled = await customer.get(`/api/pay/requests/${pr.body.data.id}`);
    assert.equal(polled.body.data.status, 'succeeded');
    const clock = await owner.post('/api/demo/clock', { days: 11 });
    assert.equal(clock.body.data.day.feesAssessed, 1);
    const detail = await owner.get(`/api/plans/${planId}`);
    assert.equal(detail.body.data.fees[0].amountKes, 100);
    assert.equal(detail.body.data.summary.bucket, '1-7');
    const item = detail.body.data.items[2].id;
    const req = await attendant.post(`/api/plans/${planId}/requests`, {
      kind: 'reschedule',
      itemId: item,
      requestedDate: '2026-12-20',
      note: 'Salary delayed',
    });
    assert.equal(req.status, 201);
    const decided = await owner.post(`/api/requests/${req.body.data.id}/decide`, {
      approve: true,
      note: 'ok',
    });
    assert.equal(decided.body.data.version, 2);
    const dash = await owner.get('/api/overview');
    assert.equal(dash.status, 200);
    assert.equal(dash.body.data.states.rescheduled, 1);
    const books = await owner.get('/api/books');
    assert.deepEqual(books.body.data.report.problems, []);
    const receipt = await customer.get(`/api/payments/${polled.body.data.paymentId}/receipt`);
    assert.equal(receipt.body.data.receiptNo, 'R-000001');
    assert.ok(Client);
  });
});
