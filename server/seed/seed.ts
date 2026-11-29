import { addDays, nairobiDate, startOfNairobiDay } from '../../shared/time.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db/core.ts';
import { insert } from '../db/core.ts';
import { createRequest, decideRequest, defaultPlan } from '../domain/changes.ts';
import type { Actor, Ctx } from '../domain/context.ts';
import { recordPayment } from '../domain/ledger.ts';
import { runDay } from '../domain/day.ts';
import { createPlan, quotePlan } from '../domain/plans.ts';
import {
  createCustomer,
  saveProduct,
  saveTemplate,
  updateShop,
  type TemplateInput,
} from '../domain/setup.ts';

/**
 * Synthetic data for the demo and the tests. Every name, number and amount is invented. Phone numbers are
 * in the 0700 000 xxx block. History is built by running the real domain code day by day on a stepping
 * clock, so every receipt, fee, reschedule and journal line was made by the same rules as a live one. The
 * data is dated relative to `now`, so the ageing buckets are filled whatever day the demo is opened.
 */
export const DEMO_PIN = '246810';
export const HISTORY_DAYS = 63;

export interface SeedOptions {
  now: number;
  config: Config;
  /** PBKDF2 hash of DEMO_PIN, precomputed so opening the demo does not spend CPU deriving it. */
  pinHash: string;
  yieldToMain?: () => Promise<void>;
}

const TEMPLATES: Record<string, TemplateInput> = {
  phone: {
    name: 'Phone: 20% down, 6 weeks',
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
  },
  uniform: {
    name: 'Uniforms: 30% down, 4 weeks',
    depositPercent: 30,
    instalments: 4,
    frequency: 'weekly',
    graceDays: 3,
    planFeeKes: 150,
    lateFeeFlatKes: 50,
    lateFeeCapInstalmentKes: 50,
    lateFeeCapTotalKes: 150,
    releaseRule: 'deposit',
    active: true,
  },
  appliance: {
    name: 'Appliance: 25% down, 8 weeks',
    depositPercent: 25,
    instalments: 8,
    frequency: 'weekly',
    graceDays: 3,
    planFeeKes: 900,
    lateFeeFlatKes: 100,
    lateFeeCapInstalmentKes: 100,
    lateFeeCapTotalKes: 600,
    releaseRule: 'half',
    active: true,
  },
  solar: {
    name: 'Solar kit: 15% down, 10 weeks',
    depositPercent: 15,
    instalments: 10,
    frequency: 'weekly',
    graceDays: 3,
    planFeeKes: 475,
    lateFeeFlatKes: 100,
    lateFeeCapInstalmentKes: 100,
    lateFeeCapTotalKes: 500,
    releaseRule: 'half',
    active: true,
  },
  furniture: {
    name: 'Furniture: 20% down, 3 months',
    depositPercent: 20,
    instalments: 3,
    frequency: 'monthly',
    graceDays: 5,
    planFeeKes: 360,
    lateFeeFlatKes: 150,
    lateFeeCapInstalmentKes: 150,
    lateFeeCapTotalKes: 450,
    releaseRule: 'completion',
    active: true,
  },
};

const PRODUCTS: Record<string, [string, number]> = {
  phone: ['Smartphone, 64 GB', 18_000],
  uniform: ['School uniform set', 4_800],
  tv: ['32-inch television', 24_000],
  solar: ['Solar lighting kit', 9_500],
  sewing: ['Sewing machine', 15_500],
  mattress: ['Mattress, 5 x 6', 12_000],
  cooker: ['Two-burner gas cooker', 6_500],
};

const CUSTOMERS: Record<string, [string, string]> = {
  amina: ['Amina Demo', '0700000101'],
  wanjiru: ['Wanjiru Demo', '0700000102'],
  otieno: ['Otieno Demo', '0700000103'],
  njeri: ['Njeri Demo', '0700000104'],
  kamau: ['Kamau Demo', '0700000105'],
  akinyi: ['Akinyi Demo', '0700000106'],
  mutua: ['Mutua Demo', '0700000107'],
  atieno: ['Atieno Demo', '0700000108'],
  chebet: ['Chebet Demo', '0700000109'],
  hassan: ['Hassan Demo', '0700000110'],
  peter: ['Peter Demo', '0700000111'],
  grace: ['Grace Demo', '0700000112'],
  ali: ['Ali Demo', '0700000113'],
  zawadi: ['Zawadi Demo', '0700000114'],
  kiprop: ['Kiprop Demo', '0700000115'],
  faith: ['Faith Demo', '0700000116'],
};

/** What each customer's plan does. `pays` lists the instalment numbers (0 = deposit) paid and how many days after each is due. */
interface PlanScript {
  who: keyof typeof CUSTOMERS;
  product: keyof typeof PRODUCTS;
  template: keyof typeof TEMPLATES;
  /** Days after the start of history that the plan is agreed. */
  start: number;
  /** [seq, days after due date] pairs of payments made in full, or every instalment on its due date. */
  pays: [number, number][] | 'on-time';
}

const SCRIPTS: PlanScript[] = [
  {
    who: 'amina',
    product: 'uniform',
    template: 'uniform',
    start: 3,
    pays: [
      [0, 0],
      [1, 0],
      [2, 1],
      [3, 0],
      [4, 0],
    ],
  },
  {
    who: 'wanjiru',
    product: 'phone',
    template: 'phone',
    start: 8,
    pays: [
      [0, 0],
      [1, 0],
      [2, 1],
      [3, 0],
      [4, 2],
      [5, 0],
      [6, 0],
    ],
  },
  {
    who: 'otieno',
    product: 'mattress',
    template: 'furniture',
    start: 12,
    pays: [
      [0, 0],
      [1, 2],
    ],
  },
  {
    who: 'njeri',
    product: 'tv',
    template: 'appliance',
    start: 7,
    pays: [
      [0, 0],
      [1, 0],
      [2, 2],
      [3, 0],
      [4, 0],
      [5, 1],
      [6, 0],
    ],
  },
  {
    who: 'kamau',
    product: 'solar',
    template: 'solar',
    start: 28,
    pays: [
      [0, 0],
      [1, 1],
      [2, 0],
    ],
  },
  {
    who: 'akinyi',
    product: 'sewing',
    template: 'appliance',
    start: 5,
    pays: [
      [0, 0],
      [1, 0],
    ],
  },
  { who: 'mutua', product: 'tv', template: 'appliance', start: 0, pays: [[0, 1]] },
  {
    who: 'atieno',
    product: 'cooker',
    template: 'appliance',
    start: 40,
    pays: [
      [0, 0],
      [1, 1],
    ],
  },
  { who: 'chebet', product: 'phone', template: 'phone', start: 56, pays: [[0, 0]] },
  { who: 'hassan', product: 'uniform', template: 'uniform', start: 60, pays: [] },
  { who: 'peter', product: 'phone', template: 'phone', start: 30, pays: 'on-time' },
  { who: 'grace', product: 'uniform', template: 'uniform', start: 45, pays: 'on-time' },
  { who: 'ali', product: 'cooker', template: 'appliance', start: 35, pays: 'on-time' },
  { who: 'zawadi', product: 'solar', template: 'solar', start: 20, pays: 'on-time' },
  { who: 'kiprop', product: 'mattress', template: 'furniture', start: 25, pays: 'on-time' },
  { who: 'faith', product: 'phone', template: 'phone', start: 50, pays: 'on-time' },
  // Amina's own plan, agreed today with its deposit still unpaid: the customer's guided path starts here.
  { who: 'amina', product: 'solar', template: 'solar', start: HISTORY_DAYS, pays: [] },
];

export async function seedDemo(db: Db, opts: SeedOptions): Promise<{ firstDay: string }> {
  const today = nairobiDate(opts.now);
  const first = addDays(today, -HISTORY_DAYS);
  let at = startOfNairobiDay(first) + 9 * 3_600_000;
  const now = () => at;
  const owner = insertUser(db, 'owner', 'Mercy Owner (demo)', 'owner', opts.pinHash, null, now());
  const attendant = insertUser(
    db,
    'attendant',
    'Brian Attendant (demo)',
    'attendant',
    opts.pinHash,
    null,
    now(),
  );
  insertUser(db, 'viewer', 'Faith Accountant (demo)', 'viewer', opts.pinHash, null, now());
  const ownerActor: Actor = {
    id: owner,
    name: 'Mercy Owner (demo)',
    role: 'owner',
    customerId: null,
  };
  const attendantActor: Actor = {
    id: attendant,
    name: 'Brian Attendant (demo)',
    role: 'attendant',
    customerId: null,
  };
  const ctx = (actor: Actor): Ctx => ({ db, now, actor, requestId: 'seed' });
  const O = ctx(ownerActor);
  const A = ctx(attendantActor);

  updateShop(O, {
    name: 'Kijani Home and Phones (demo)',
    place: 'Nairobi, demo data',
    excessMode: 'reduce_final',
    waiveFeeOnSettle: true,
  });
  const productIds: Record<string, number> = {};
  for (const [k, [name, price]] of Object.entries(PRODUCTS))
    productIds[k] = saveProduct(O, null, { name, cashPriceKes: price, active: true });
  const templateIds: Record<string, number> = {};
  for (const [k, t] of Object.entries(TEMPLATES)) templateIds[k] = saveTemplate(O, null, t);
  const customerIds: Record<string, number> = {};
  for (const [k, [name, phone]] of Object.entries(CUSTOMERS))
    customerIds[k] = await createCustomer(A, opts.config.phoneHashKey, { name, phone });
  insertUser(
    db,
    'amina',
    'Amina Demo',
    'customer',
    opts.pinHash,
    customerIds.amina as number,
    now(),
  );

  const planIds = new Map<PlanScript, number>();
  const dueOf = (planId: number, seq: number): string =>
    (
      db
        .prepare(
          `SELECT (SELECT due_date FROM item_due_dates d WHERE d.item_id = i.id ORDER BY version_id DESC LIMIT 1) AS due
         FROM schedule_items i WHERE i.plan_id = ? AND i.seq = ?`,
        )
        .get(planId, seq) as { due: string }
    ).due;
  let receiptN = 0;

  for (let day = 0; day <= HISTORY_DAYS; day += 1) {
    const date = addDays(first, day);
    at = startOfNairobiDay(date) + 5 * 60_000;
    runDay(O);
    at = startOfNairobiDay(date) + 10 * 3_600_000;

    for (const s of SCRIPTS.filter((x) => x.start === day)) {
      const base = {
        customerId: customerIds[s.who] as number,
        productId: productIds[s.product] as number,
        templateId: templateIds[s.template] as number,
      };
      const q = await quotePlan(A, base);
      const { planId } = await createPlan(A, opts.config.phoneHashKey, {
        ...base,
        summaryHash: q.summaryHash,
        confirmPhone: (CUSTOMERS[s.who] as [string, string])[1],
      });
      planIds.set(s, planId);
    }
    for (const s of SCRIPTS) {
      const planId = planIds.get(s);
      if (planId === undefined) continue;
      const pays: [number, number][] =
        s.pays === 'on-time'
          ? (
              db
                .prepare('SELECT seq FROM schedule_items WHERE plan_id = ? ORDER BY seq')
                .all(planId) as { seq: number }[]
            ).map((r) => [r.seq, 0])
          : s.pays;
      for (const [seq, lateBy] of pays) {
        if (addDays(dueOf(planId, seq), lateBy) !== date) continue;
        const item = db
          .prepare('SELECT amount_kes FROM schedule_items WHERE plan_id = ? AND seq = ?')
          .get(planId, seq) as { amount_kes: number };
        const owedFee = (
          db
            .prepare(
              `SELECT COALESCE(SUM(f.amount_kes),0) AS n FROM fees f WHERE f.plan_id = ? AND f.item_id = (SELECT id FROM schedule_items WHERE plan_id = ? AND seq = ?)`,
            )
            .get(planId, planId, seq) as { n: number }
        ).n;
        receiptN += 1;
        recordPayment(A, {
          planId,
          // pay what the instalment needs, plus any late fee already charged on it
          amountKes: item.amount_kes + owedFee,
          method: 'mpesa_prompt',
          sourceRef: `seed:${receiptN}`,
          mpesaReceipt: `SEED${String(receiptN).padStart(6, '0')}`,
          payerMasked: '2547****000',
          note: 'Demo history',
        });
      }
    }

    // One reschedule (Atieno asks for more time on instalment 2), one default (Mutua), one cancelled-never-paid plan stays open.
    const atieno = SCRIPTS.find((x) => x.who === 'atieno');
    if (atieno && planIds.has(atieno) && day === HISTORY_DAYS - 11) {
      const planId = planIds.get(atieno) as number;
      const item = db
        .prepare('SELECT id FROM schedule_items WHERE plan_id = ? AND seq = 2')
        .get(planId) as { id: number };
      const reqId = createRequest(A, {
        planId,
        kind: 'reschedule',
        itemId: item.id,
        requestedDate: addDays(date, 9),
        note: 'Customer asked for more time after a delayed salary.',
      });
      at += 3_600_000;
      decideRequest(O, { id: reqId, approve: true, note: 'Agreed once; dates after it move too.' });
    }
    const mutua = SCRIPTS.find((x) => x.who === 'mutua');
    if (mutua && day === HISTORY_DAYS - 12)
      defaultPlan(
        O,
        planIds.get(mutua) as number,
        'No payment for six weeks and no answer to three calls. Marked defaulted by the owner.',
      );
    if (opts.yieldToMain) await opts.yieldToMain();
  }

  // A prompt the customer tapped twice, whose second success arrived after the plan was already paid: held as a credit for a person to deal with.
  const amina = SCRIPTS.find((x) => x.who === 'amina') as PlanScript;
  receiptN += 1;
  at = startOfNairobiDay(today) + 9 * 3_600_000;
  recordPayment(A, {
    planId: planIds.get(amina) as number,
    amountKes: 700,
    method: 'mpesa_prompt',
    sourceRef: `seed:${receiptN}`,
    mpesaReceipt: `SEED${String(receiptN).padStart(6, '0')}`,
    payerMasked: '2547****101',
    note: 'Second prompt, arrived after the plan was paid',
  });
  return { firstDay: first };
}

function insertUser(
  db: Db,
  username: string,
  name: string,
  role: string,
  pinHash: string,
  customerId: number | null,
  at: number,
): number {
  return insert(
    db,
    'INSERT INTO users (username, name, role, pin_hash, customer_id, created_at) VALUES (?,?,?,?,?,?)',
    username,
    name,
    role,
    pinHash,
    customerId,
    at,
  );
}
