/**
 * The plain-language agreement summary. Built from the terms only, so the same terms always give the same
 * text. The server stores it with its SHA-256 and refuses to create a plan unless the caller echoes that
 * hash: what the customer saw is what was agreed (docs/DECISIONS.md, ADR 8).
 */
import { formatKes } from './money.ts';
import { formatDateLong } from './time.ts';
import { RELEASE_LABEL, type ReleaseRule } from './release.ts';
import type { ExcessMode } from './allocation.ts';
import type { LateFeeRule } from './lateFee.ts';
import type { PlanTerms, ScheduleLine } from './schedule.ts';

export interface AgreementInput {
  shopName: string;
  customerName: string;
  customerPhoneMasked: string;
  productName: string;
  terms: PlanTerms;
  schedule: ScheduleLine[];
  rule: LateFeeRule;
  release: ReleaseRule;
  excess: ExcessMode;
  waiveFeeOnSettle: boolean;
}

export interface Agreement {
  /** One short sentence per line, in the order a person reads them. */
  lines: string[];
  text: string;
  /** The extra cost of paying in instalments: the flat plan fee. */
  extraCostKes: number;
  /** The most late fees can add if every instalment is missed. */
  worstCaseLateFeesKes: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function maxLateFees(rule: LateFeeRule, instalments: number): number {
  const each = Math.min(rule.flatKes, rule.capPerInstalmentKes);
  return Math.min(rule.capTotalKes, each * instalments);
}

export function buildAgreement(i: AgreementInput): Agreement {
  const t = i.terms;
  const inst = i.schedule.filter((l) => l.kind === 'instalment');
  const deposit = i.schedule.find((l) => l.kind === 'deposit');
  const first = inst[0] as ScheduleLine;
  const last = inst[inst.length - 1] as ScheduleLine;
  const same = inst.slice(0, -1).every((l) => l.amountKes === first.amountKes);
  const every = t.frequency === 'weekly' ? 'week' : 'month';
  const worst = maxLateFees(i.rule, inst.length);
  const lines: string[] = [
    `${i.shopName} agrees to let ${i.customerName} (phone ${i.customerPhoneMasked}) pay for ${i.productName} over time.`,
    `Cash price: ${formatKes(t.cashPriceKes)}.`,
    t.planFeeKes > 0
      ? `Plan fee: ${formatKes(t.planFeeKes)}, one flat fee for paying in instalments. It is not interest and it does not grow.`
      : 'There is no plan fee.',
    `Total to pay if every payment is on time: ${formatKes(t.cashPriceKes + t.planFeeKes)}.`,
    `Extra cost of paying in instalments: ${formatKes(t.planFeeKes)}.`,
    deposit
      ? `Deposit today: ${formatKes(deposit.amountKes)} (${t.depositPercent}% of the cash price).`
      : 'There is no deposit.',
    same
      ? `Then ${plural(inst.length, `${every}ly instalment`)} of ${formatKes(first.amountKes)} each, the last one ${formatKes(last.amountKes)}.`
      : `Then ${plural(inst.length, `${every}ly instalment`)}, from ${formatKes(first.amountKes)}; the last one is ${formatKes(last.amountKes)}.`,
    `First instalment ${formatDateLong(first.dueDate)}; last instalment ${formatDateLong(last.dueDate)}.`,
    i.rule.flatKes > 0
      ? `If an instalment is not paid ${plural(i.rule.graceDays, 'day')} after its due date, a flat late fee of ${formatKes(Math.min(i.rule.flatKes, i.rule.capPerInstalmentKes))} is added once for that instalment. Late fees are at most ${formatKes(i.rule.capPerInstalmentKes)} per instalment and ${formatKes(i.rule.capTotalKes)} in total (${formatKes(worst)} at the very most on this plan). A late fee never earns another late fee.`
      : 'There is no late fee.',
    `Each payment goes first to any late fee, then to the oldest unpaid instalment. ${
      i.excess === 'reduce_final'
        ? 'Extra money reduces the last instalments, so the plan ends sooner.'
        : 'Extra money is held as a credit that you can see, and is used for your next instalment.'
    }`,
    `${RELEASE_LABEL[i.release]}.`,
    'You can ask to move a due date or to settle early. The owner decides, and the old dates are kept on record.',
    i.waiveFeeOnSettle
      ? 'If you settle early, plan fee on instalments not yet due is not charged.'
      : 'If you settle early, you pay everything still owed, including the plan fee.',
    'This is an agreement to pay for goods over time. It is not a loan, and no interest is charged. It is not legal advice.',
  ];
  return {
    lines,
    text: lines.join('\n'),
    extraCostKes: t.planFeeKes,
    worstCaseLateFeesKes: worst,
  };
}
