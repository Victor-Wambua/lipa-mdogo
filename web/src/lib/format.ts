import { formatAmount, formatKes } from '../../../shared/money.ts';
import { formatDate, formatDateLong, formatDateTime } from '../../../shared/time.ts';

export { formatAmount, formatDate, formatDateLong, formatDateTime, formatKes };

/** "3 days late", "due today", "due in 2 days": always a word and a number, never colour alone. */
export function relativeDays(daysPastDue: number): string {
  if (daysPastDue > 1) return `${daysPastDue} days late`;
  if (daysPastDue === 1) return '1 day late';
  if (daysPastDue === 0) return 'due today';
  if (daysPastDue === -1) return 'due tomorrow';
  return `due in ${-daysPastDue} days`;
}

export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;
