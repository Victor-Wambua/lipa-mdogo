/**
 * Late fee rule, pure. A fee is a flat amount charged once per missed instalment, capped per instalment and
 * in total. A fee is not an instalment, so nothing here can ever charge a fee on a fee.
 */
import { MAX_KES } from './money.ts';
import { addDays } from './time.ts';

export interface LateFeeRule {
  /** Flat fee for one missed instalment. 0 means no late fee. */
  flatKes: number;
  /** No single instalment is charged more than this. */
  capPerInstalmentKes: number;
  /** All late fees on a plan together never exceed this. */
  capTotalKes: number;
  /** Days after the due date during which paying is still on time. */
  graceDays: number;
}

export const MAX_GRACE_DAYS = 14;
/** Guardrail: the total of late fees on a plan may not exceed this share of the cash price. */
export const MAX_TOTAL_CAP_PERCENT = 10;

export const ZERO_RULE: LateFeeRule = {
  flatKes: 0,
  capPerInstalmentKes: 0,
  capTotalKes: 0,
  graceDays: 0,
};

/** The last day on which paying an instalment is still on time. */
export const lastOnTimeDay = (dueDate: string, graceDays: number): string =>
  addDays(dueDate, graceDays);

/** True when `today` (a Nairobi date) is after the last on-time day: 00:00 the next day is the cut-off. */
export const isMissed = (dueDate: string, graceDays: number, today: string): boolean =>
  today > lastOnTimeDay(dueDate, graceDays);

/** The fee for one newly missed instalment, given the fees already charged on the plan. */
export function feeFor(rule: LateFeeRule, feesSoFarKes: number): number {
  const room = rule.capTotalKes - feesSoFarKes;
  return Math.max(0, Math.min(rule.flatKes, rule.capPerInstalmentKes, room));
}

/** The largest total cap a shop may set for a plan of this cash price. */
export const maxTotalCap = (cashPriceKes: number): number =>
  Math.floor((cashPriceKes * MAX_TOTAL_CAP_PERCENT) / 100);

/** The cap that applies to a plan: the template's, limited by the guardrail. */
export const effectiveRule = (rule: LateFeeRule, cashPriceKes: number): LateFeeRule => ({
  ...rule,
  capTotalKes: Math.min(rule.capTotalKes, maxTotalCap(cashPriceKes)),
});

export function validateRule(rule: LateFeeRule): string | null {
  const whole = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_KES;
  if (![rule.flatKes, rule.capPerInstalmentKes, rule.capTotalKes].every(whole))
    return 'Late fee amounts must be whole shillings, zero or more.';
  if (!Number.isInteger(rule.graceDays) || rule.graceDays < 0 || rule.graceDays > MAX_GRACE_DAYS)
    return `Grace days must be from 0 to ${MAX_GRACE_DAYS}.`;
  if (rule.flatKes > 0 && rule.capPerInstalmentKes < 1)
    return 'Set a per-instalment cap when there is a late fee.';
  if (rule.flatKes > 0 && rule.capTotalKes < rule.capPerInstalmentKes)
    return 'The total cap cannot be smaller than the per-instalment cap.';
  return null;
}
