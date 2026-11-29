import { get } from '../db/core.ts';
import { forbidden, notFound } from '../lib/errors.ts';
import type { Ctx } from './context.ts';

/**
 * A customer sees their own plans and nothing else. Staff see every plan. The same answer ("we could not
 * find that") is given for a plan that does not exist and one that belongs to someone else, so ids
 * cannot be probed.
 */
export function assertPlan(ctx: Ctx, planId: number): void {
  const row = get<{ customer_id: number }>(
    ctx.db,
    'SELECT customer_id FROM plans WHERE id = ?',
    planId,
  );
  if (!row) throw notFound('We could not find that plan.');
  if (ctx.actor.role === 'customer' && row.customer_id !== ctx.actor.customerId)
    throw notFound('We could not find that plan.');
}

export function assertCustomer(ctx: Ctx, customerId: number): void {
  if (ctx.actor.role === 'customer' && customerId !== ctx.actor.customerId)
    throw forbidden('You can only see your own details.');
}

/** Plan ids a customer may see, or null for staff (no limit). */
export const planScope = (ctx: Ctx): number | null =>
  ctx.actor.role === 'customer' ? (ctx.actor.customerId ?? -1) : null;
