/**
 * Rescheduling, pure. The chosen unpaid instalment moves to a later date and every later unpaid
 * instalment moves by the same number of days, so the spacing is kept. Amounts never change.
 */
import { addDays, daysBetween } from './time.ts';

export const MAX_SHIFT_DAYS = 60;

export interface MovableItem {
  id: number;
  seq: number;
  dueDate: string;
  outstandingKes: number;
}

export interface RescheduleResult {
  shiftDays: number;
  /** New due dates for the items that move; everything else keeps its date. */
  moves: { id: number; from: string; to: string }[];
}

/** A message a person can act on, or the new dates. */
export function planReschedule(
  items: MovableItem[],
  itemId: number,
  newDate: string,
  today: string,
): RescheduleResult | string {
  const target = items.find((i) => i.id === itemId);
  if (!target) return 'That instalment is not on this plan.';
  if (target.outstandingKes <= 0)
    return 'That instalment is already paid, so there is nothing to move.';
  if (newDate < today) return 'Pick a date that is today or later.';
  const shiftDays = daysBetween(target.dueDate, newDate);
  if (shiftDays <= 0) return 'Pick a date after the current due date.';
  if (shiftDays > MAX_SHIFT_DAYS) return `A due date can move by at most ${MAX_SHIFT_DAYS} days.`;
  const moves = items
    .filter((i) => i.outstandingKes > 0 && i.seq >= target.seq)
    .sort((a, b) => a.seq - b.seq)
    .map((i) => ({ id: i.id, from: i.dueDate, to: addDays(i.dueDate, shiftDays) }));
  return { shiftDays, moves };
}
