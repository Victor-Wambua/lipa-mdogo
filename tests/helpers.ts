import type { SqlJsStatic } from 'sql.js';
import { openNodeDb } from '../server/db/nodeSqlite.ts';
import { openSqlJsDb } from '../server/db/sqljs.ts';
import type { Db } from '../server/db/core.ts';
import type { Actor, Ctx } from '../server/domain/context.ts';
import { createPlan, quotePlan } from '../server/domain/plans.ts';
import { createCustomer, saveProduct, saveTemplate, updateShop } from '../server/domain/setup.ts';
import { startOfNairobiDay } from '../shared/time.ts';

let sqlJsModule: Promise<SqlJsStatic> | undefined;

/** A fresh, migrated database. `LIPA_TEST_DB=sqljs` runs the same tests on the browser's SQLite build. */
export async function openTestDb(): Promise<Db> {
  if (process.env.LIPA_TEST_DB === 'sqljs') {
    const { default: initSqlJs } = await import('sql.js');
    sqlJsModule ??= initSqlJs();
    return openSqlJsDb(await sqlJsModule);
  }
  return openNodeDb(':memory:');
}

export const OWNER: Actor = { id: 1, name: 'Test Owner', role: 'owner', customerId: null };
export const ATTENDANT: Actor = {
  id: 2,
  name: 'Test Attendant',
  role: 'attendant',
  customerId: null,
};

/** A mutable clock set to noon Nairobi on a fixed day, so no test depends on the date it runs. */
export function fixedClock(date = '2026-11-28') {
  let t = startOfNairobiDay(date) + 12 * 3600 * 1000;
  return {
    now: () => t,
    set: (d: string, hour = 12, minute = 0) => {
      t = startOfNairobiDay(d) + (hour * 60 + minute) * 60 * 1000;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

export type Clock = ReturnType<typeof fixedClock>;

export function ctxFor(
  db: Db,
  clock: Clock = fixedClock(),
  actor: Actor = OWNER,
): Ctx & { clock: Clock } {
  return { db, now: clock.now, actor, requestId: 'test', clock };
}

export const PHONE_KEY = 'test-phone-key-not-a-secret';
export const PHONE = '0700000101';

export interface World {
  ctx: Ctx & { clock: Clock };
  customerId: number;
  productId: number;
  templateId: number;
}

export interface WorldOptions {
  date?: string;
  price?: number;
  excess?: 'reduce_final' | 'credit';
  waive?: boolean;
  template?: Partial<Parameters<typeof saveTemplate>[2]>;
}

/** A shop with one product (KES 18,000), the brief's template (20 % deposit, 6 weekly, grace 2, fee KES 100 capped 100/500) and one customer. */
export async function seedWorld(db: Db, opts: WorldOptions = {}): Promise<World> {
  const ctx = ctxFor(db, fixedClock(opts.date ?? '2026-11-28'));
  updateShop(ctx, {
    name: 'Test Shop',
    place: 'Nowhere',
    excessMode: opts.excess ?? 'reduce_final',
    waiveFeeOnSettle: opts.waive ?? false,
  });
  const productId = saveProduct(ctx, null, {
    name: 'Test phone',
    cashPriceKes: opts.price ?? 18_000,
    active: true,
  });
  const templateId = saveTemplate(ctx, null, {
    name: '20% over 6 weeks',
    depositPercent: 20,
    instalments: 6,
    frequency: 'weekly',
    graceDays: 2,
    planFeeKes: 600,
    lateFeeFlatKes: 100,
    lateFeeCapInstalmentKes: 100,
    lateFeeCapTotalKes: 500,
    releaseRule: 'half',
    active: true,
    ...opts.template,
  });
  const customerId = await createCustomer(ctx, PHONE_KEY, { name: 'Test Customer', phone: PHONE });
  return { ctx, customerId, productId, templateId };
}

/** Quote and confirm a plan the way the counter does. */
export async function makePlan(
  w: World,
  overrides: { customerId?: number; productId?: number; templateId?: number; phone?: string } = {},
) {
  const base = {
    customerId: overrides.customerId ?? w.customerId,
    productId: overrides.productId ?? w.productId,
    templateId: overrides.templateId ?? w.templateId,
  };
  const quote = await quotePlan(w.ctx, base);
  return createPlan(w.ctx, PHONE_KEY, {
    ...base,
    summaryHash: quote.summaryHash,
    confirmPhone: overrides.phone ?? PHONE,
  });
}

let n = 0;
/** A unique source reference for a recorded payment. */
export const ref = (): string => `test:${(n += 1)}`;
