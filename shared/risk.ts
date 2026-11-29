/** Portfolio-at-risk arithmetic, pure. Days late are counted from the due date (ADR 6a). */
import { daysBetween } from './time.ts';

export const BUCKETS = ['1-7', '8-30', '30+'] as const;
export type Bucket = (typeof BUCKETS)[number];

export const BUCKET_LABEL: Record<Bucket, string> = {
  '1-7': '1 to 7 days late',
  '8-30': '8 to 30 days late',
  '30+': 'Over 30 days late',
};

export const daysLate = (dueDate: string, today: string): number =>
  Math.max(0, daysBetween(dueDate, today));

/** null when the instalment is not late yet. */
export function bucketOf(late: number): Bucket | null {
  if (late <= 0) return null;
  if (late <= 7) return '1-7';
  if (late <= 30) return '8-30';
  return '30+';
}

export interface PlanRisk {
  /** Everything still owed on the plan. */
  outstandingKes: number;
  /** Days late of the plan's oldest overdue instalment; 0 when none is overdue. */
  oldestDaysLate: number;
}

export interface RiskSummary {
  totalOutstandingKes: number;
  buckets: Record<Bucket, { plans: number; outstandingKes: number; percent: number }>;
  atRiskKes: number;
  atRiskPercent: number;
}

/** Whole percent to one decimal place, from integers: no float touches an amount. */
export const percentOf = (part: number, whole: number): number =>
  whole <= 0 ? 0 : Math.round((part * 1000) / whole) / 10;

/** A plan's whole outstanding balance sits in the bucket of its oldest overdue instalment. */
export function summariseRisk(plans: PlanRisk[]): RiskSummary {
  const total = plans.reduce((s, p) => s + p.outstandingKes, 0);
  const buckets = Object.fromEntries(
    BUCKETS.map((b) => [b, { plans: 0, outstandingKes: 0, percent: 0 }]),
  ) as RiskSummary['buckets'];
  for (const p of plans) {
    const b = bucketOf(p.oldestDaysLate);
    if (!b) continue;
    buckets[b].plans += 1;
    buckets[b].outstandingKes += p.outstandingKes;
  }
  let atRisk = 0;
  for (const b of BUCKETS) {
    buckets[b].percent = percentOf(buckets[b].outstandingKes, total);
    atRisk += buckets[b].outstandingKes;
  }
  return {
    totalOutstandingKes: total,
    buckets,
    atRiskKes: atRisk,
    atRiskPercent: percentOf(atRisk, total),
  };
}

/** Share of what has fallen due that has been paid, as a percent with one decimal. 100 when nothing is due. */
export function collectionRate(dueKes: number, paidOfDueKes: number): number {
  return dueKes <= 0 ? 100 : percentOf(Math.min(paidOfDueKes, dueKes), dueKes);
}
