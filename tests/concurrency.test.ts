import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { scalar } from '../server/db/core.ts';
import { verifyBooks } from '../server/domain/books.ts';
import { createRequest, decideRequest } from '../server/domain/changes.ts';
import { runDay } from '../server/domain/day.ts';
import { recordPayment } from '../server/domain/ledger.ts';
import { itemPositions } from '../server/domain/plans.ts';
import { makePlan, openTestDb, ref, seedWorld } from './helpers.ts';

/**
 * The domain code is synchronous and each action runs in one BEGIN IMMEDIATE transaction, so two actors
 * "at once" are two calls that interleave only at transaction boundaries. These tests run the pairs the
 * threat model names and check that exactly one winner emerges and the books stay valid.
 */
describe('two actors on one resource', () => {
  it('the same gateway success delivered twice at once records once', async () => {
    const db = await openTestDb();
    const w = await seedWorld(db);
    const { planId } = await makePlan(w);
    const input = {
      planId,
      amountKes: 3_600,
      method: 'mpesa_prompt' as const,
      sourceRef: 'gw:simulator:dup',
      mpesaReceipt: 'SIMDUP0001',
    };
    const results = await Promise.all([1, 2, 3].map(async () => recordPayment(w.ctx, input)));
    assert.equal(results.filter((r) => !r.replayed).length, 1);
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM payments', [], 0), 1);
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM receipts', [], 0), 1);
    assert.deepEqual(verifyBooks(db).problems, []);
  });

  it('two payments racing on one instalment never over-allocate it', async () => {
    const db = await openTestDb();
    const w = await seedWorld(db);
    const { planId } = await makePlan(w);
    w.ctx.clock.set('2026-12-05');
    await Promise.all([
      Promise.resolve().then(() =>
        recordPayment(w.ctx, {
          planId,
          amountKes: 5_000,
          method: 'mpesa_prompt',
          sourceRef: ref(),
        }),
      ),
      Promise.resolve().then(() =>
        recordPayment(w.ctx, {
          planId,
          amountKes: 5_000,
          method: 'mpesa_prompt',
          sourceRef: ref(),
        }),
      ),
    ]);
    const items = itemPositions(db, planId);
    assert.ok(items.every((i) => i.paidKes + i.waivedKes <= i.amountKes));
    assert.equal(scalar(db, 'SELECT SUM(amount_kes) FROM receipts', [], 0), 10_000);
    assert.deepEqual(verifyBooks(db).problems, []);
  });

  it('two owners approving the same request: one wins, the other is told it was decided', async () => {
    const db = await openTestDb();
    const w = await seedWorld(db);
    const { planId } = await makePlan(w);
    const item = itemPositions(db, planId)[1]!;
    const id = createRequest(w.ctx, {
      planId,
      kind: 'reschedule',
      itemId: item.id,
      requestedDate: '2026-12-12',
      note: '',
    });
    const outcomes = await Promise.allSettled([
      Promise.resolve().then(() => decideRequest(w.ctx, { id, approve: true, note: 'a' })),
      Promise.resolve().then(() => decideRequest(w.ctx, { id, approve: true, note: 'b' })),
    ]);
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
    assert.equal(
      scalar(db, 'SELECT COUNT(*) FROM plan_versions WHERE plan_id = ?', [planId], 0),
      2,
    );
  });

  it('the day job run twice at once charges each late fee once', async () => {
    const db = await openTestDb();
    const w = await seedWorld(db);
    const { planId } = await makePlan(w);
    w.ctx.clock.set('2026-12-20');
    await Promise.all([
      Promise.resolve().then(() => runDay(w.ctx)),
      Promise.resolve().then(() => runDay(w.ctx)),
    ]);
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM days', [], 0), 1);
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM fees WHERE plan_id = ?', [planId], 0), 2);
  });
});
