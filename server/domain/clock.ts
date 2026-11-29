import { DAY_MS, nairobiDate } from '../../shared/time.ts';
import { get, run } from '../db/core.ts';
import type { Db } from '../db/core.ts';
import { conflict, unprocessable } from '../lib/errors.ts';
import { audit } from './audit.ts';
import type { Ctx } from './context.ts';
import { runDay, type DayResult } from './day.ts';

/**
 * The demo clock: real time plus a whole number of days, kept in the database so a reload keeps it. It exists
 * only so a demo can show lateness without waiting. It never goes backwards (the journal is append-only;
 * Reset demo goes back) and every screen that shows a date near it says it is the demo date.
 */
export interface DemoClock {
  now(): number;
  offsetDays(): number;
  advance(days: number): number;
}

export const MAX_ADVANCE_DAYS = 120;
export const MAX_TOTAL_OFFSET_DAYS = 400;
const KEY = 'demo_clock_offset_days';

export function createDemoClock(db: Db, realNow: () => number = Date.now): DemoClock {
  let offset =
    Number(
      get<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', KEY)?.value ?? 0,
    ) || 0;
  return {
    now: () => realNow() + offset * DAY_MS,
    offsetDays: () => offset,
    advance(days) {
      offset += days;
      run(
        db,
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        KEY,
        String(offset),
      );
      return offset;
    },
  };
}

export interface AdvanceResult {
  offsetDays: number;
  today: string;
  day: DayResult;
}

/** Move the demo clock forward by whole days, then run the day job for the new date. */
export function advanceDemoClock(ctx: Ctx, clock: DemoClock, days: number): AdvanceResult {
  if (!Number.isInteger(days) || days < 1)
    throw unprocessable(
      'Move the demo clock forward by a whole number of days, at least 1.',
      'days',
    );
  if (days > MAX_ADVANCE_DAYS)
    throw unprocessable(
      `Move the demo clock by at most ${MAX_ADVANCE_DAYS} days at a time.`,
      'days',
    );
  if (clock.offsetDays() + days > MAX_TOTAL_OFFSET_DAYS)
    throw conflict(
      'The demo clock is far enough ahead. Use Reset demo to start again.',
      'clock_limit',
    );
  const offsetDays = clock.advance(days);
  audit(ctx, 'clock.advance', 'demo_clock', 'offset', { days, offsetDays });
  const day = runDay(ctx);
  return { offsetDays, today: nairobiDate(ctx.now()), day };
}
