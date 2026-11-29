import { EXCESS_MODES, type ExcessMode } from '../../shared/allocation.ts';
import { validateRule } from '../../shared/lateFee.ts';
import { maskPhone, normalisePhone } from '../../shared/phone.ts';
import { validateReminder, type ReminderKind } from '../../shared/reminders.ts';
import { RELEASE_RULES, type ReleaseRule } from '../../shared/release.ts';
import { FREQUENCIES, type Frequency } from '../../shared/schedule.ts';
import { all, get, insert, run, tx } from '../db/core.ts';
import { hmacHex } from '../lib/crypto.ts';
import { conflict, notFound, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';

export interface ShopInput {
  name: string;
  place: string;
  excessMode: ExcessMode;
  waiveFeeOnSettle: boolean;
}

export function updateShop(ctx: Ctx, s: ShopInput): void {
  if (!EXCESS_MODES.includes(s.excessMode))
    throw unprocessable('Choose what happens to extra money.', 'excessMode');
  tx(ctx.db, () => {
    run(
      ctx.db,
      `INSERT INTO shops (id, name, place, excess_mode, waive_fee_on_settle) VALUES (1,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, place = excluded.place, excess_mode = excluded.excess_mode, waive_fee_on_settle = excluded.waive_fee_on_settle`,
      s.name,
      s.place,
      s.excessMode,
      s.waiveFeeOnSettle ? 1 : 0,
    );
    audit(ctx, 'shop.update', 'shop', 1, {
      excessMode: s.excessMode,
      waiveFeeOnSettle: s.waiveFeeOnSettle,
    });
  });
}

export interface ProductInput {
  name: string;
  cashPriceKes: number;
  active: boolean;
}

export function saveProduct(ctx: Ctx, id: number | null, p: ProductInput): number {
  return tx(ctx.db, () => {
    if (id === null) {
      const newId = insert(
        ctx.db,
        'INSERT INTO products (name, cash_price_kes, active) VALUES (?,?,?)',
        p.name,
        p.cashPriceKes,
        p.active ? 1 : 0,
      );
      audit(ctx, 'product.create', 'product', newId, { cashPriceKes: p.cashPriceKes });
      return newId;
    }
    if (!get(ctx.db, 'SELECT id FROM products WHERE id = ?', id))
      throw notFound('We could not find that product.');
    // Plans already agreed keep the price they were agreed at: they copy it, they do not point at it.
    run(
      ctx.db,
      'UPDATE products SET name = ?, cash_price_kes = ?, active = ? WHERE id = ?',
      p.name,
      p.cashPriceKes,
      p.active ? 1 : 0,
      id,
    );
    audit(ctx, 'product.update', 'product', id, { cashPriceKes: p.cashPriceKes, active: p.active });
    return id;
  });
}

export interface TemplateInput {
  name: string;
  depositPercent: number;
  instalments: number;
  frequency: Frequency;
  graceDays: number;
  planFeeKes: number;
  lateFeeFlatKes: number;
  lateFeeCapInstalmentKes: number;
  lateFeeCapTotalKes: number;
  releaseRule: ReleaseRule;
  active: boolean;
}

export function validateTemplate(t: TemplateInput): { field: string; message: string } | null {
  if (!Number.isInteger(t.depositPercent) || t.depositPercent < 5 || t.depositPercent > 80)
    return {
      field: 'depositPercent',
      message: 'The deposit must be from 5% to 80% of the cash price.',
    };
  if (!Number.isInteger(t.instalments) || t.instalments < 2 || t.instalments > 26)
    return { field: 'instalments', message: 'Use from 2 to 26 instalments.' };
  if (!FREQUENCIES.includes(t.frequency))
    return { field: 'frequency', message: 'Choose weekly or monthly.' };
  if (!RELEASE_RULES.includes(t.releaseRule))
    return { field: 'releaseRule', message: 'Choose when the goods are released.' };
  const rule = validateRule({
    flatKes: t.lateFeeFlatKes,
    capPerInstalmentKes: t.lateFeeCapInstalmentKes,
    capTotalKes: t.lateFeeCapTotalKes,
    graceDays: t.graceDays,
  });
  if (rule) return { field: 'lateFeeFlatKes', message: rule };
  return null;
}

export function saveTemplate(ctx: Ctx, id: number | null, t: TemplateInput): number {
  const bad = validateTemplate(t);
  if (bad) throw unprocessable(bad.message, bad.field);
  const cols = [
    t.name,
    t.depositPercent,
    t.instalments,
    t.frequency,
    t.graceDays,
    t.planFeeKes,
    t.lateFeeFlatKes,
    t.lateFeeCapInstalmentKes,
    t.lateFeeCapTotalKes,
    t.releaseRule,
    t.active ? 1 : 0,
  ];
  return tx(ctx.db, () => {
    if (id === null) {
      const newId = insert(
        ctx.db,
        `INSERT INTO plan_templates (name, deposit_percent, instalments, frequency, grace_days, plan_fee_kes,
           late_fee_flat_kes, late_fee_cap_instalment_kes, late_fee_cap_total_kes, release_rule, active)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        ...cols,
      );
      audit(ctx, 'template.create', 'template', newId, { name: t.name });
      return newId;
    }
    if (!get(ctx.db, 'SELECT id FROM plan_templates WHERE id = ?', id))
      throw notFound('We could not find that plan template.');
    // Plans already agreed copied their terms; editing a template never changes them.
    run(
      ctx.db,
      `UPDATE plan_templates SET name = ?, deposit_percent = ?, instalments = ?, frequency = ?, grace_days = ?,
         plan_fee_kes = ?, late_fee_flat_kes = ?, late_fee_cap_instalment_kes = ?, late_fee_cap_total_kes = ?,
         release_rule = ?, active = ? WHERE id = ?`,
      ...cols,
      id,
    );
    audit(ctx, 'template.update', 'template', id, { name: t.name });
    return id;
  });
}

/** Create a customer. The number is stored as a keyed hash and a masked copy, never in the clear. */
export async function createCustomer(
  ctx: Ctx,
  phoneKey: string,
  input: { name: string; phone: string },
): Promise<number> {
  const phone = normalisePhone(input.phone);
  if (!phone) throw unprocessable('Enter a Safaricom number like 0712 345 678.', 'phone');
  const hash = await hmacHex(phoneKey, phone);
  return tx(ctx.db, () => {
    const dup = get<{ name: string; phone_masked: string }>(
      ctx.db,
      'SELECT name, phone_masked FROM customers WHERE phone_hash = ?',
      hash,
    );
    if (dup)
      throw conflict(
        `That number is already on file for ${dup.name} (${dup.phone_masked}). Open that customer instead of adding another.`,
        'duplicate_phone',
      );
    const id = insert(
      ctx.db,
      'INSERT INTO customers (name, phone_masked, phone_hash, created_at, created_by) VALUES (?,?,?,?,?)',
      input.name,
      maskPhone(phone),
      hash,
      ctx.now(),
      ctx.actor.id,
    );
    audit(ctx, 'customer.create', 'customer', id, { phone: maskPhone(phone) });
    return id;
  });
}

export function setReminderWording(ctx: Ctx, kind: ReminderKind, text: string): void {
  const bad = validateReminder(text);
  if (bad) throw unprocessable(bad, kind);
  tx(ctx.db, () => {
    run(
      ctx.db,
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      `reminder_${kind}`,
      text.trim(),
    );
    audit(ctx, 'reminder.edit', 'setting', kind);
  });
}

export const listProducts = (ctx: Ctx) =>
  all<{ id: number; name: string; cash_price_kes: number; active: number }>(
    ctx.db,
    'SELECT id, name, cash_price_kes, active FROM products ORDER BY active DESC, name',
  ).map((r) => ({
    id: r.id,
    name: r.name,
    cashPriceKes: r.cash_price_kes,
    active: r.active === 1,
  }));

export const listTemplates = (ctx: Ctx) =>
  all<{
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
  }>(ctx.db, 'SELECT * FROM plan_templates ORDER BY active DESC, id').map((r) => ({
    id: r.id,
    name: r.name,
    depositPercent: r.deposit_percent,
    instalments: r.instalments,
    frequency: r.frequency,
    graceDays: r.grace_days,
    planFeeKes: r.plan_fee_kes,
    lateFeeFlatKes: r.late_fee_flat_kes,
    lateFeeCapInstalmentKes: r.late_fee_cap_instalment_kes,
    lateFeeCapTotalKes: r.late_fee_cap_total_kes,
    releaseRule: r.release_rule,
    active: r.active === 1,
  }));

export const listCustomers = (ctx: Ctx) =>
  all<{ id: number; name: string; phone_masked: string }>(
    ctx.db,
    'SELECT id, name, phone_masked FROM customers ORDER BY name',
  ).map((r) => ({ id: r.id, name: r.name, phoneMasked: r.phone_masked }));

export const getShop = (ctx: Ctx) => {
  const s = get<{
    name: string;
    place: string;
    excess_mode: ExcessMode;
    waive_fee_on_settle: number;
  }>(ctx.db, 'SELECT name, place, excess_mode, waive_fee_on_settle FROM shops WHERE id = 1');
  return s
    ? {
        name: s.name,
        place: s.place,
        excessMode: s.excess_mode,
        waiveFeeOnSettle: s.waive_fee_on_settle === 1,
      }
    : null;
};
