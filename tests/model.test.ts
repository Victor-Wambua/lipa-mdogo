import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { verifyBooks } from '../server/domain/books.ts';
import { createRequest, decideRequest, defaultPlan } from '../server/domain/changes.ts';
import { runDay } from '../server/domain/day.ts';
import { recordPayment, refundCredit, waiveLateFee } from '../server/domain/ledger.ts';
import { creditBalance, feePositions, itemPositions, loadPlan } from '../server/domain/plans.ts';
import { HttpError } from '../server/lib/errors.ts';
import { addDays, nairobiDate } from '../shared/time.ts';
import { makePlan, openTestDb, ref, seedWorld } from './helpers.ts';

type Step =
  | { t: 'pay'; amount: number }
  | { t: 'day'; days: number }
  | { t: 'reschedule'; shift: number }
  | { t: 'waive' }
  | { t: 'settle' }
  | { t: 'default' }
  | { t: 'refund' };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.integer({ min: 1, max: 9_000 }).map((amount) => ({ t: 'pay', amount }) as Step),
  },
  {
    weight: 4,
    arbitrary: fc.integer({ min: 1, max: 20 }).map((days) => ({ t: 'day', days }) as Step),
  },
  {
    weight: 2,
    arbitrary: fc.integer({ min: 1, max: 14 }).map((shift) => ({ t: 'reschedule', shift }) as Step),
  },
  { weight: 1, arbitrary: fc.constant({ t: 'waive' } as Step) },
  { weight: 1, arbitrary: fc.constant({ t: 'settle' } as Step) },
  { weight: 1, arbitrary: fc.constant({ t: 'default' } as Step) },
  { weight: 1, arbitrary: fc.constant({ t: 'refund' } as Step) },
);

describe('model-based test: any sequence of actions leaves the books valid', () => {
  it('payments, days passing, reschedules, waivers, settlements, defaults and refunds in any order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('reduce_final' as const, 'credit' as const),
        fc.boolean(),
        fc.array(stepArb, { minLength: 1, maxLength: 24 }),
        async (excess, waive, steps) => {
          const db = await openTestDb();
          const w = await seedWorld(db, { excess, waive });
          const { planId } = await makePlan(w);
          const ctx = w.ctx;
          const attempt = (fn: () => unknown) => {
            try {
              fn();
            } catch (e) {
              // a refusal with a plain message is the rule working; anything else is a bug
              if (!(e instanceof HttpError)) throw e;
            }
          };
          let paidSoFar = 0;
          for (const s of steps) {
            switch (s.t) {
              case 'pay':
                attempt(() => {
                  recordPayment(ctx, {
                    planId,
                    amountKes: s.amount,
                    method: 'mpesa_prompt',
                    sourceRef: ref(),
                  });
                  paidSoFar += s.amount;
                });
                break;
              case 'day':
                ctx.clock.advance(s.days * 86_400_000);
                runDay(ctx);
                break;
              case 'reschedule':
                attempt(() => {
                  const open = itemPositions(db, planId).find((i) => i.outstandingKes > 0);
                  if (!open) return;
                  const id = createRequest(ctx, {
                    planId,
                    kind: 'reschedule',
                    itemId: open.id,
                    requestedDate: addDays(open.dueDate, s.shift),
                    note: 'model',
                  });
                  decideRequest(ctx, { id, approve: true, note: 'model' });
                });
                break;
              case 'waive':
                attempt(() => {
                  const f = feePositions(db, planId).find((x) => x.outstandingKes > 0);
                  if (f) waiveLateFee(ctx, f.id, 'model waiver');
                });
                break;
              case 'settle':
                attempt(() => {
                  const id = createRequest(ctx, {
                    planId,
                    kind: 'early_settlement',
                    note: 'model',
                  });
                  decideRequest(ctx, { id, approve: true, note: 'model' });
                });
                break;
              case 'default':
                attempt(() => defaultPlan(ctx, planId, 'model default after missed payments'));
                break;
              case 'refund':
                attempt(() => refundCredit(ctx, planId, 'model refund'));
                break;
            }
            const report = verifyBooks(db);
            assert.deepEqual(report.problems, [], `after ${JSON.stringify(s)}`);
            const plan = loadPlan(db, planId);
            const fees = feePositions(db, planId);
            assert.ok(fees.reduce((a, f) => a + f.amountKes, 0) <= plan.late_fee_cap_total_kes);
            assert.ok(fees.every((f) => f.amountKes <= plan.late_fee_cap_instalment_kes));
            assert.ok(creditBalance(db, planId) >= 0);
            const items = itemPositions(db, planId);
            assert.ok(items.every((i) => i.outstandingKes >= 0));
            assert.ok(
              paidSoFar >=
                items.reduce((a, i) => a + i.paidKes, 0) +
                  fees.reduce((a, f) => a + f.paidKes, 0) -
                  0,
            );
            assert.ok(nairobiDate(ctx.now()) >= plan.agreement_date);
          }
        },
      ),
      { numRuns: 120 },
    );
  });
});
