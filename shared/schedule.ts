/**
 * Schedule generation: a pure function of the agreed terms. Nothing here reads a clock or a database.
 *
 * The rules, each stated once (docs/DECISIONS.md, ADR 3 and 4):
 * - Deposit = cash price x percent / 100, rounded half up.
 * - The balance (cash price - deposit) and the flat plan fee are each split over `instalments` with the
 *   integer quotient; **the remainder goes to the final instalment**. Nothing else rounds.
 * - Instalment k is due `7k` days after the agreement date (weekly), or `k` months after it on the same
 *   day of the month, clamped to the month's last day (monthly), always computed from the agreement date.
 * - The deposit is due on the agreement date.
 */
import { MAX_KES, isPositiveKes, roundDiv } from './money.ts';
import { addDays, addMonthsClamped, isDate } from './time.ts';

export const FREQUENCIES = ['weekly', 'monthly'] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export const MIN_INSTALMENTS = 1;
export const MAX_INSTALMENTS = 26;

export interface PlanTerms {
  cashPriceKes: number;
  /** Whole percent of the cash price paid on the agreement date. */
  depositPercent: number;
  /** One flat extra cost of paying over time, in whole shillings. 0 for none. */
  planFeeKes: number;
  instalments: number;
  frequency: Frequency;
  /** Nairobi calendar date of the agreement. */
  agreementDate: string;
}

export interface ScheduleLine {
  /** 0 is the deposit; 1 to n are the instalments. */
  seq: number;
  kind: 'deposit' | 'instalment';
  /** The part of this line that is the price of the goods. */
  principalKes: number;
  /** The part of this line that is the flat plan fee (always 0 for the deposit). */
  feeKes: number;
  amountKes: number;
  dueDate: string;
}

export const depositFor = (cashPriceKes: number, depositPercent: number): number =>
  roundDiv(cashPriceKes * depositPercent, 100);

/** Total the customer owes if they never pay late: cash price plus the flat plan fee. */
export const totalOwedKes = (t: Pick<PlanTerms, 'cashPriceKes' | 'planFeeKes'>): number =>
  t.cashPriceKes + t.planFeeKes;

export function dueDateFor(agreementDate: string, k: number, frequency: Frequency): string {
  if (k === 0) return agreementDate;
  return frequency === 'weekly'
    ? addDays(agreementDate, 7 * k)
    : addMonthsClamped(agreementDate, k);
}

/** A message a person can act on, or null when the terms can be turned into a schedule. */
export function validateTerms(t: PlanTerms): string | null {
  if (!isPositiveKes(t.cashPriceKes))
    return 'The cash price must be a whole number of shillings above zero.';
  if (!Number.isInteger(t.depositPercent) || t.depositPercent < 0 || t.depositPercent > 95)
    return 'The deposit must be a whole percent from 0 to 95.';
  if (!Number.isSafeInteger(t.planFeeKes) || t.planFeeKes < 0 || t.planFeeKes > MAX_KES)
    return 'The plan fee must be whole shillings, zero or more.';
  if (
    !Number.isInteger(t.instalments) ||
    t.instalments < MIN_INSTALMENTS ||
    t.instalments > MAX_INSTALMENTS
  )
    return `The number of instalments must be from ${MIN_INSTALMENTS} to ${MAX_INSTALMENTS}.`;
  if (!FREQUENCIES.includes(t.frequency)) return 'Choose weekly or monthly.';
  if (!isDate(t.agreementDate)) return 'The agreement date is not a valid date.';
  if (t.cashPriceKes + t.planFeeKes > MAX_KES)
    return 'The total is above the largest amount allowed.';
  const balance = t.cashPriceKes - depositFor(t.cashPriceKes, t.depositPercent);
  if (balance < t.instalments)
    return 'The balance after the deposit is too small to split into that many instalments.';
  return null;
}

export function buildSchedule(t: PlanTerms): ScheduleLine[] {
  const problem = validateTerms(t);
  if (problem) throw new RangeError(problem);
  const deposit = depositFor(t.cashPriceKes, t.depositPercent);
  const balance = t.cashPriceKes - deposit;
  const n = t.instalments;
  const principalEach = Math.floor(balance / n);
  const feeEach = Math.floor(t.planFeeKes / n);
  const lines: ScheduleLine[] = [];
  if (deposit > 0)
    lines.push({
      seq: 0,
      kind: 'deposit',
      principalKes: deposit,
      feeKes: 0,
      amountKes: deposit,
      dueDate: t.agreementDate,
    });
  for (let k = 1; k <= n; k += 1) {
    const last = k === n;
    const principalKes = last ? balance - principalEach * (n - 1) : principalEach;
    const feeKes = last ? t.planFeeKes - feeEach * (n - 1) : feeEach;
    lines.push({
      seq: k,
      kind: 'instalment',
      principalKes,
      feeKes,
      amountKes: principalKes + feeKes,
      dueDate: dueDateFor(t.agreementDate, k, t.frequency),
    });
  }
  return lines;
}

export const lastDueDate = (lines: ScheduleLine[]): string =>
  (lines[lines.length - 1] as ScheduleLine).dueDate;
