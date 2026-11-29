/**
 * Early settlement: the exact amount to clear a plan today, and what is waived. Pure.
 * Unpaid plan fee on instalments that are not yet due is waived only if the shop's setting says so.
 */
import type { OpenFee } from './allocation.ts';

export interface SettlementItem {
  dueDate: string;
  outstandingKes: number;
  /** The plan-fee part of this instalment (fixed when the schedule was built). */
  feeKes: number;
}

export interface SettlementQuote {
  /** Everything still owed, before any waiver. */
  owedKes: number;
  /** Unpaid plan fee on instalments not yet due, waived when the setting allows. */
  waiveKes: number;
  /** What the customer pays to finish today. */
  payKes: number;
  /** Per instalment: the part waived (index matches the input). */
  waivedPerItem: number[];
}

export function settlementQuote(input: {
  today: string;
  fees: OpenFee[];
  items: SettlementItem[];
  waiveFutureFee: boolean;
}): SettlementQuote {
  const owedKes =
    input.fees.reduce((s, f) => s + f.outstandingKes, 0) +
    input.items.reduce((s, i) => s + i.outstandingKes, 0);
  const waivedPerItem = input.items.map((i) =>
    input.waiveFutureFee && i.dueDate > input.today ? Math.min(i.feeKes, i.outstandingKes) : 0,
  );
  const waiveKes = waivedPerItem.reduce((s, n) => s + n, 0);
  return { owedKes, waiveKes, payKes: owedKes - waiveKes, waivedPerItem };
}
