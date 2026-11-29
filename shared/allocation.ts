/**
 * Allocation of one payment, pure. The rule is fixed and the same for everyone:
 *
 * 1. outstanding late fees, oldest first;
 * 2. instalments due on or before today (the deposit is due on the agreement date), oldest first;
 * 3. whatever is left is the excess, handled by the shop's setting:
 *    - `reduce_final`: applied to the last instalments backwards (the plan ends sooner);
 *    - `credit`: held as a visible credit and applied to the next instalment when it falls due.
 *    Once everything is paid, any further money is a credit in either mode: nothing goes negative.
 */
export const EXCESS_MODES = ['reduce_final', 'credit'] as const;
export type ExcessMode = (typeof EXCESS_MODES)[number];

export interface OpenFee {
  id: number;
  outstandingKes: number;
  /** Nairobi date the fee was assessed; orders fees oldest first. */
  assessedOn: string;
}
export interface OpenItem {
  id: number;
  seq: number;
  dueDate: string;
  outstandingKes: number;
}
export interface AllocationLine {
  target: 'fee' | 'item';
  id: number;
  amountKes: number;
}
export interface AllocationResult {
  allocations: AllocationLine[];
  /** Money that goes to no fee or instalment and is held as credit. */
  creditKes: number;
}

export interface AllocationInput {
  paymentKes: number;
  today: string;
  fees: OpenFee[];
  items: OpenItem[];
  excess: ExcessMode;
}

export function allocate(input: AllocationInput): AllocationResult {
  if (!Number.isSafeInteger(input.paymentKes) || input.paymentKes < 0)
    throw new RangeError('A payment is a whole number of shillings, zero or more.');
  let left = input.paymentKes;
  const allocations: AllocationLine[] = [];
  const take = (target: 'fee' | 'item', id: number, outstanding: number) => {
    const amountKes = Math.min(left, outstanding);
    if (amountKes > 0) {
      allocations.push({ target, id, amountKes });
      left -= amountKes;
    }
  };
  const fees = input.fees
    .filter((f) => f.outstandingKes > 0)
    .sort((a, b) => a.assessedOn.localeCompare(b.assessedOn) || a.id - b.id);
  for (const f of fees) take('fee', f.id, f.outstandingKes);

  const open = input.items.filter((i) => i.outstandingKes > 0);
  const byDue = (a: OpenItem, b: OpenItem) => a.dueDate.localeCompare(b.dueDate) || a.seq - b.seq;
  const due = open.filter((i) => i.dueDate <= input.today).sort(byDue);
  for (const i of due) take('item', i.id, i.outstandingKes);

  if (input.excess === 'reduce_final' && left > 0) {
    const later = open
      .filter((i) => i.dueDate > input.today)
      .sort(byDue)
      .reverse();
    for (const i of later) take('item', i.id, i.outstandingKes);
  }
  return { allocations, creditKes: left };
}

/** What one payment would do, for the "what if I pay KES X now" calculator. */
export const sumAllocated = (lines: AllocationLine[]): number =>
  lines.reduce((s, l) => s + l.amountKes, 0);
