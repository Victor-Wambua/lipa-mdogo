import { Hono } from 'hono/tiny';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { REMINDER_KINDS } from '../shared/reminders.ts';
import { can, type Permission } from '../shared/permissions.ts';
import { RELEASE_RULES } from '../shared/release.ts';
import { EXCESS_MODES } from '../shared/allocation.ts';
import { FREQUENCIES } from '../shared/schedule.ts';
import { nairobiDate } from '../shared/time.ts';
import { COOKIE_NAME, csrfOk, loadSession, login, logout } from './auth.ts';
import type { Config } from './config.ts';
import { all, get } from './db/core.ts';
import type { Db } from './db/core.ts';
import { verifyBooks } from './domain/books.ts';
import {
  cancelPlan,
  createRequest,
  decideRequest,
  defaultPlan,
  listRequests,
} from './domain/changes.ts';
import { advanceDemoClock, type DemoClock } from './domain/clock.ts';
import type { Ctx } from './domain/context.ts';
import { runDay } from './domain/day.ts';
import { trialBalance } from './domain/journal.ts';
import { waiveLateFee } from './domain/ledger.ts';
import {
  createPayRequest,
  listPayRequests,
  refreshPayRequest,
  type Gateways,
} from './domain/payRequests.ts';
import { createPlan, quotePlan } from './domain/plans.ts';
import {
  auditLog,
  handbackNote,
  listExceptions,
  listPlans,
  listReminders,
  overview,
  planDetail,
  receiptView,
  resolveException,
  whatIf,
} from './domain/reports.ts';
import {
  createCustomer,
  getShop,
  listCustomers,
  listProducts,
  listTemplates,
  saveProduct,
  saveTemplate,
  setReminderWording,
  updateShop,
} from './domain/setup.ts';
import { randomHex, sha256Hex } from './lib/crypto.ts';
import { badRequest, conflict, forbidden, HttpError, unauthorized } from './lib/errors.ts';
import * as v from './lib/validate.ts';

export interface AppDeps {
  db: Db;
  config: Config;
  /** Business time: what plans, fees and receipts are dated by. In the demo it includes the demo clock. */
  now?: () => number;
  /** Real time, for sessions and lockouts, so moving the demo clock never signs anyone out. Defaults to `now`. */
  sessionNow?: () => number;
  gateways?: Gateways;
  demoClock?: DemoClock;
}

type Env = {
  Variables: {
    ctx: Ctx;
    csrf: string;
    text: string;
    requestId: string;
    sessionState: 'ok' | 'idle' | 'none';
  };
};
type C = Context<Env>;

const MAX_BODY = 1_048_576;
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function createApp({
  db,
  config,
  now = Date.now,
  sessionNow,
  gateways = {},
  demoClock,
}: AppDeps) {
  const sNow = sessionNow ?? now;
  const app = new Hono<Env>();
  const running = new Map<string, Promise<void>>();

  app.use('*', async (c, next) => {
    const requestId = c.req.header('x-request-id') ?? randomHex(6);
    c.header('X-Request-Id', requestId);
    c.set('requestId', requestId);
    c.set('text', '');
    await next();
    c.header('Content-Security-Policy', CSP);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    c.header('Cache-Control', 'no-store');
  });

  // Cookie auth, so a state-changing request must come from this origin and echo the CSRF token.
  app.use('/api/*', async (c, next) => {
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
    if (mutating) {
      const origin = c.req.header('origin');
      const host = c.req.header('host');
      if (origin) {
        let originHost = '';
        try {
          originHost = new URL(origin).host;
        } catch {
          /* rejected below */
        }
        if (!host || originHost !== host) throw forbidden('That request came from another site.');
      }
      const len = Number(c.req.header('content-length') ?? 0);
      if (len > MAX_BODY) throw new HttpError(413, 'too_large', 'That request is too large.');
      const text = await c.req.text();
      if (text.length > MAX_BODY)
        throw new HttpError(413, 'too_large', 'That request is too large.');
      c.set('text', text);
    }
    const session = await loadSession(db, config, sNow, getCookie(c, COOKIE_NAME));
    const requestId = c.get('requestId');
    if (session && session !== 'idle') {
      c.set('ctx', { db, now, actor: session.actor, requestId });
      c.set('csrf', session.csrf);
      c.set('sessionState', 'ok');
      if (mutating && !csrfOk(c.req.header('x-csrf-token'), session.csrf))
        throw forbidden('Your page is out of date. Reload and try again.');
    } else {
      c.set('sessionState', session === 'idle' ? 'idle' : 'none');
    }
    await next();
  });

  const ctxOf = (c: C): Ctx => {
    const ctx = c.get('ctx') as Ctx | undefined;
    if (!ctx) {
      if (c.get('sessionState') === 'idle') {
        deleteCookie(c, COOKIE_NAME, { path: '/' });
        throw new HttpError(
          401,
          'session_locked',
          'You were signed out after a few minutes of no activity. Sign in again.',
        );
      }
      throw unauthorized();
    }
    return ctx;
  };
  const perm =
    (p: Permission): MiddlewareHandler<Env> =>
    async (c, next) => {
      const ctx = ctxOf(c);
      if (!can(ctx.actor.role, p)) throw forbidden(`Your role (${ctx.actor.role}) cannot do that.`);
      await next();
    };
  const json = (c: C): Record<string, unknown> => {
    try {
      return v.asObject(JSON.parse(c.get('text') || 'null'));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw badRequest('Send a JSON object.');
    }
  };

  /**
   * Every create needs an Idempotency-Key. The same key with the same body returns the first answer and does
   * nothing again; the same key with a different body is refused. Concurrent repeats wait for the first.
   */
  const idem: MiddlewareHandler<Env> = async (c, next) => {
    const ctx = ctxOf(c);
    const key = c.req.header('idempotency-key') ?? '';
    if (!/^[\x21-\x7e]{8,128}$/.test(key))
      throw badRequest(
        'Send an Idempotency-Key header of 8 to 128 characters.',
        undefined,
        'idempotency_key_required',
      );
    const scope = `${ctx.actor.id}|${c.req.method} ${c.req.path}`;
    const hash = await sha256Hex(c.get('text'));
    const id = `${scope}|${key}`;
    const prior = running.get(id);
    if (prior) await prior.catch(() => undefined);
    const stored = get<{ request_hash: string; status: number; response: string }>(
      db,
      'SELECT request_hash, status, response FROM idempotency_keys WHERE key = ? AND scope = ?',
      key,
      scope,
    );
    if (stored) {
      if (stored.request_hash !== hash)
        throw conflict(
          'That Idempotency-Key was already used for a different request.',
          'idempotency_conflict',
        );
      return new Response(stored.response, {
        status: stored.status,
        headers: { 'Content-Type': 'application/json', 'Idempotent-Replayed': 'true' },
      });
    }
    let release: () => void = () => undefined;
    running.set(id, new Promise<void>((r) => (release = r)));
    try {
      await next();
      const res = c.res;
      if (res.status >= 200 && res.status < 300) {
        const body = await res.clone().text();
        db.prepare(
          'INSERT OR IGNORE INTO idempotency_keys (key, scope, request_hash, status, response, created_at) VALUES (?,?,?,?,?,?)',
        ).run(key, scope, hash, res.status, body, sNow());
      }
    } finally {
      running.delete(id);
      release();
    }
    return undefined;
  };

  const idOf = (c: C, name = 'id') => v.id(c.req.param(name), name);
  const keyOf = (c: C): string => c.req.header('idempotency-key') as string;
  const ok = (c: C, data: unknown, status: 200 | 201 | 202 = 200) => c.json({ data }, status);

  // ---- auth -----------------------------------------------------------------------------------
  app.get('/api/health', (c) => c.json({ ok: true }));

  app.post('/api/auth/login', async (c) => {
    const body = json(c);
    v.only(body, ['username', 'pin']);
    const s = await login(
      db,
      config,
      sNow,
      v.str(body, 'username', { max: 40 }),
      typeof body.pin === 'string' ? body.pin : '',
    );
    setCookie(c, COOKIE_NAME, s.token, {
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: Math.floor(config.sessionTtlMs / 1000),
    });
    db.prepare(
      `INSERT INTO audit_log (at, actor_id, actor_name, actor_role, action, entity, entity_id, request_id) VALUES (?,?,?,?,?,?,?,?)`,
    ).run(
      now(),
      s.actor.id,
      s.actor.name,
      s.actor.role,
      'auth.login',
      'user',
      String(s.actor.id),
      'login',
    );
    return ok(c, { csrf: s.csrf, user: publicUser(s.actor) });
  });
  app.post('/api/auth/logout', async (c) => {
    await logout(db, getCookie(c, COOKIE_NAME));
    deleteCookie(c, COOKIE_NAME, { path: '/' });
    return ok(c, { ok: true });
  });
  app.get('/api/auth/me', (c) => {
    const ctx = ctxOf(c);
    return ok(c, {
      csrf: c.get('csrf'),
      user: publicUser(ctx.actor),
      today: nairobiDate(now()),
      demo: config.demo,
      demoOffsetDays: demoClock?.offsetDays() ?? 0,
      allowScenarios: config.allowScenarios,
      idleTimeoutMs: config.idleTimeoutMs,
    });
  });

  // ---- reads ----------------------------------------------------------------------------------
  app.get('/api/overview', perm('dashboard.view'), (c) => ok(c, overview(ctxOf(c))));
  app.get('/api/plans', perm('plan.view'), (c) => ok(c, listPlans(ctxOf(c), planFilter(c))));
  app.get('/api/me/plans', perm('customer.self'), (c) => ok(c, listPlans(ctxOf(c))));
  app.get('/api/plans/:id', (c) => ok(c, planDetail(ctxOf(c), idOf(c))));
  app.get('/api/plans/:id/what-if', (c) => {
    const n = Number(c.req.query('amount'));
    return ok(c, whatIf(ctxOf(c), idOf(c), n));
  });
  app.get('/api/plans/:id/handback', perm('plan.view'), (c) =>
    ok(c, handbackNote(ctxOf(c), idOf(c))),
  );
  app.get('/api/payments/:id/receipt', (c) => ok(c, receiptView(ctxOf(c), idOf(c))));
  app.get('/api/customers', perm('plan.view'), (c) => ok(c, listCustomers(ctxOf(c))));
  app.get('/api/products', perm('plan.view'), (c) => ok(c, listProducts(ctxOf(c))));
  app.get('/api/templates', perm('plan.view'), (c) => ok(c, listTemplates(ctxOf(c))));
  app.get('/api/shop', perm('plan.view'), (c) => ok(c, getShop(ctxOf(c))));
  app.get('/api/requests', perm('plan.view'), (c) => ok(c, listRequests(ctxOf(c))));
  app.get('/api/exceptions', perm('exception.view'), (c) =>
    ok(c, listExceptions(ctxOf(c), c.req.query('status'))),
  );
  app.get('/api/reminders', perm('reminder.view'), (c) => ok(c, listReminders(ctxOf(c))));
  app.get('/api/audit', perm('audit.view'), (c) => ok(c, auditLog(ctxOf(c))));
  app.get('/api/books', perm('audit.view'), (c) =>
    ok(c, { report: verifyBooks(db), trialBalance: trialBalance(db) }),
  );
  app.get('/api/days', perm('audit.view'), (c) =>
    ok(
      c,
      all(
        db,
        'SELECT date, ran_at AS ranAt, fees_count AS feesCount, fees_total_kes AS feesTotalKes, credit_applied_kes AS creditAppliedKes, reminders_count AS remindersCount FROM days ORDER BY date DESC LIMIT 30',
      ),
    ),
  );

  // ---- writes ---------------------------------------------------------------------------------
  app.put('/api/shop', perm('setup.manage'), (c) => {
    const b = json(c);
    v.only(b, ['name', 'place', 'excessMode', 'waiveFeeOnSettle']);
    updateShop(ctxOf(c), {
      name: v.str(b, 'name', { max: 80 }),
      place: v.str(b, 'place', { max: 80, optional: true }),
      excessMode: v.oneOf(b, 'excessMode', EXCESS_MODES),
      waiveFeeOnSettle: v.bool(b, 'waiveFeeOnSettle'),
    });
    return ok(c, getShop(ctxOf(c)));
  });

  const productBody = (c: C) => {
    const b = json(c);
    v.only(b, ['name', 'cashPriceKes', 'active']);
    return {
      name: v.str(b, 'name', { min: 2, max: 80 }),
      cashPriceKes: v.kes(b, 'cashPriceKes'),
      active: b.active === undefined ? true : v.bool(b, 'active'),
    };
  };
  app.post('/api/products', perm('setup.manage'), idem, (c) =>
    ok(c, { id: saveProduct(ctxOf(c), null, productBody(c)) }, 201),
  );
  app.put('/api/products/:id', perm('setup.manage'), (c) =>
    ok(c, { id: saveProduct(ctxOf(c), idOf(c), productBody(c)) }),
  );

  const templateBody = (c: C) => {
    const b = json(c);
    v.only(b, [
      'name',
      'depositPercent',
      'instalments',
      'frequency',
      'graceDays',
      'planFeeKes',
      'lateFeeFlatKes',
      'lateFeeCapInstalmentKes',
      'lateFeeCapTotalKes',
      'releaseRule',
      'active',
    ]);
    return {
      name: v.str(b, 'name', { min: 2, max: 60 }),
      depositPercent: v.int(b, 'depositPercent', 0, 95),
      instalments: v.int(b, 'instalments', 1, 26),
      frequency: v.oneOf(b, 'frequency', FREQUENCIES),
      graceDays: v.int(b, 'graceDays', 0, 14),
      planFeeKes: v.kes(b, 'planFeeKes', { min: 0 }),
      lateFeeFlatKes: v.kes(b, 'lateFeeFlatKes', { min: 0 }),
      lateFeeCapInstalmentKes: v.kes(b, 'lateFeeCapInstalmentKes', { min: 0 }),
      lateFeeCapTotalKes: v.kes(b, 'lateFeeCapTotalKes', { min: 0 }),
      releaseRule: v.oneOf(b, 'releaseRule', RELEASE_RULES),
      active: b.active === undefined ? true : v.bool(b, 'active'),
    };
  };
  app.post('/api/templates', perm('setup.manage'), idem, (c) =>
    ok(c, { id: saveTemplate(ctxOf(c), null, templateBody(c)) }, 201),
  );
  app.put('/api/templates/:id', perm('setup.manage'), (c) =>
    ok(c, { id: saveTemplate(ctxOf(c), idOf(c), templateBody(c)) }),
  );

  app.post('/api/customers', perm('customer.manage'), idem, async (c) => {
    const b = json(c);
    v.only(b, ['name', 'phone']);
    const id = await createCustomer(ctxOf(c), config.phoneHashKey, {
      name: v.str(b, 'name', { min: 2, max: 60 }),
      phone: v.str(b, 'phone', { max: 20 }),
    });
    return ok(c, { id }, 201);
  });

  app.post('/api/plans/quote', perm('plan.create'), async (c) => {
    const b = json(c);
    v.only(b, ['customerId', 'productId', 'templateId']);
    const q = await quotePlan(ctxOf(c), {
      customerId: v.id(b.customerId, 'customerId'),
      productId: v.id(b.productId, 'productId'),
      templateId: v.id(b.templateId, 'templateId'),
    });
    return ok(c, q);
  });
  app.post('/api/plans', perm('plan.create'), idem, async (c) => {
    const b = json(c);
    v.only(b, ['customerId', 'productId', 'templateId', 'summaryHash', 'confirmPhone']);
    const r = await createPlan(ctxOf(c), config.phoneHashKey, {
      customerId: v.id(b.customerId, 'customerId'),
      productId: v.id(b.productId, 'productId'),
      templateId: v.id(b.templateId, 'templateId'),
      summaryHash: v.str(b, 'summaryHash', { max: 64 }),
      confirmPhone: v.str(b, 'confirmPhone', { max: 20 }),
    });
    return ok(c, r, 201);
  });

  app.post('/api/plans/:id/requests', perm('request.create'), idem, (c) => {
    const b = json(c);
    v.only(b, ['kind', 'itemId', 'requestedDate', 'note']);
    const kind = v.oneOf(b, 'kind', ['reschedule', 'early_settlement'] as const);
    const id = createRequest(ctxOf(c), {
      planId: idOf(c),
      kind,
      ...(kind === 'reschedule'
        ? { itemId: v.id(b.itemId, 'itemId'), requestedDate: v.date(b, 'requestedDate') }
        : {}),
      note: v.str(b, 'note', { max: 300, optional: true }),
    });
    return ok(c, { id }, 201);
  });
  app.post('/api/requests/:id/decide', perm('request.decide'), idem, (c) => {
    const b = json(c);
    v.only(b, ['approve', 'note']);
    return ok(
      c,
      decideRequest(ctxOf(c), {
        id: idOf(c),
        approve: v.bool(b, 'approve'),
        note: v.str(b, 'note', { max: 300, optional: true }),
      }),
    );
  });
  app.post('/api/plans/:id/default', perm('plan.default'), idem, (c) => {
    const b = json(c);
    v.only(b, ['reason']);
    defaultPlan(ctxOf(c), idOf(c), v.str(b, 'reason', { min: 10, max: 300 }));
    return ok(c, { ok: true });
  });
  app.post('/api/plans/:id/cancel', perm('plan.cancel'), idem, (c) => {
    const b = json(c);
    v.only(b, ['reason']);
    cancelPlan(ctxOf(c), idOf(c), v.str(b, 'reason', { min: 3, max: 300 }));
    return ok(c, { ok: true });
  });
  app.post('/api/fees/:id/waive', perm('fee.waive'), idem, (c) => {
    const b = json(c);
    v.only(b, ['reason']);
    return ok(c, {
      waivedKes: waiveLateFee(ctxOf(c), idOf(c), v.str(b, 'reason', { min: 3, max: 200 })),
    });
  });
  app.post('/api/exceptions/:id/resolve', perm('exception.resolve'), idem, (c) => {
    const b = json(c);
    v.only(b, ['action', 'note']);
    resolveException(
      ctxOf(c),
      idOf(c),
      v.oneOf(b, 'action', ['apply', 'dismiss', 'refund'] as const),
      v.str(b, 'note', { min: 3, max: 300 }),
    );
    return ok(c, { ok: true });
  });
  app.put('/api/reminders/:kind', perm('reminder.edit'), (c) => {
    const kind = c.req.param('kind');
    if (!(REMINDER_KINDS as readonly string[]).includes(kind))
      throw badRequest('Unknown reminder.', 'kind');
    const b = json(c);
    v.only(b, ['text']);
    setReminderWording(
      ctxOf(c),
      kind as (typeof REMINDER_KINDS)[number],
      typeof b.text === 'string' ? b.text : '',
    );
    return ok(c, { ok: true });
  });

  app.post('/api/day/run', perm('day.run'), idem, (c) => ok(c, runDay(ctxOf(c))));
  app.post('/api/demo/clock', perm('clock.set'), idem, (c) => {
    if (!config.demo || !demoClock)
      throw new HttpError(404, 'not_found', 'There is no demo clock here.');
    const b = json(c);
    v.only(b, ['days']);
    return ok(c, advanceDemoClock(ctxOf(c), demoClock, v.int(b, 'days', 1, 120)));
  });

  // ---- paying ---------------------------------------------------------------------------------
  app.get('/api/pay/options', (c) => {
    ctxOf(c);
    return ok(c, { providers: Object.keys(gateways), allowScenarios: config.allowScenarios });
  });
  app.get('/api/pay/requests', (c) =>
    ok(c, listPayRequests(ctxOf(c), v.id(c.req.query('planId'), 'planId'))),
  );
  app.post('/api/pay/requests', perm('pay.start'), idem, async (c) => {
    const b = json(c);
    v.only(b, ['planId', 'amountKes', 'phone', 'provider', 'scenario', 'sandboxAcknowledged']);
    const view = await createPayRequest(ctxOf(c), gateways, config.allowScenarios, {
      planId: v.id(b.planId, 'planId'),
      amountKes: v.kes(b, 'amountKes'),
      phone: v.str(b, 'phone', { max: 20 }),
      provider: v.oneOf(b, 'provider', ['simulator', 'gateway', 'sandbox'] as const),
      ...(b.scenario === undefined ? {} : { scenario: v.str(b, 'scenario', { max: 40 }) }),
      idempotencyKey: keyOf(c),
      sandboxAcknowledged: b.sandboxAcknowledged === true,
    });
    return ok(c, view, 202);
  });
  app.get('/api/pay/requests/:id', async (c) =>
    ok(c, await refreshPayRequest(ctxOf(c), gateways, c.req.param('id'))),
  );

  app.notFound((c) =>
    c.json({ error: { code: 'not_found', message: 'We could not find that.' } }, 404),
  );
  app.onError((err, c) => {
    if (err instanceof HttpError) {
      const retry = (err as HttpError & { retryAfterSeconds?: number }).retryAfterSeconds;
      if (retry) c.header('Retry-After', String(retry));
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.field ? { field: err.field } : {}),
          },
        },
        err.status as 400,
      );
    }
    const msg = err instanceof Error ? err.message : 'unknown';
    // Database constraint failures are our own rules refusing a write: say so without internals.
    if (
      /append-only|exceed|never edited|never deleted|gapless|different plans|below zero|test payment|cap/.test(
        msg,
      )
    )
      return c.json(
        {
          error: {
            code: 'rule_violation',
            message: 'That change would break a money rule, so it was not made.',
          },
        },
        409,
      );
    console.error(
      JSON.stringify({
        level: 'error',
        requestId: c.get('requestId'),
        path: c.req.path,
        message: msg.slice(0, 200),
      }),
    );
    return c.json(
      {
        error: {
          code: 'internal',
          message: 'Something went wrong on our side. Nothing was saved. Try again.',
        },
      },
      500,
    );
  });

  function planFilter(c: C) {
    const status = c.req.query('status');
    const q = c.req.query('q');
    const customerId = c.req.query('customerId');
    return {
      ...(status ? { status } : {}),
      ...(q ? { q: q.slice(0, 60) } : {}),
      ...(customerId ? { customerId: v.id(customerId, 'customerId') } : {}),
    };
  }

  return app;
}

function publicUser(a: {
  id: number | null;
  name: string;
  role: string;
  customerId: number | null;
}) {
  return { id: a.id, name: a.name, role: a.role, customerId: a.customerId };
}
