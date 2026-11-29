/** When the goods are handed over. The shop picks one rule per plan; it is frozen in the agreed terms. */
export const RELEASE_RULES = ['deposit', 'half', 'completion'] as const;
export type ReleaseRule = (typeof RELEASE_RULES)[number];

export const RELEASE_LABEL: Record<ReleaseRule, string> = {
  deposit: 'Released when the deposit is paid',
  half: 'Released when half of the total is paid',
  completion: 'Released when the plan is paid in full',
};

export interface ReleaseInput {
  rule: ReleaseRule;
  /** Cash price plus plan fee. */
  totalOwedKes: number;
  /** Amount paid or waived against instalments (late fees do not count towards release). */
  settledKes: number;
  depositSettled: boolean;
}

export type ReleaseState = 'held' | 'released';

export function releaseState(i: ReleaseInput): ReleaseState {
  switch (i.rule) {
    case 'deposit':
      return i.depositSettled ? 'released' : 'held';
    case 'half':
      return i.depositSettled && i.settledKes * 2 >= i.totalOwedKes ? 'released' : 'held';
    case 'completion':
      return i.settledKes >= i.totalOwedKes ? 'released' : 'held';
  }
}
