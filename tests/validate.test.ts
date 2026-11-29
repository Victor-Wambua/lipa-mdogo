import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { insert, run } from '../server/db/core.ts';
import { verifyBooks } from '../server/domain/books.ts';
import { HttpError } from '../server/lib/errors.ts';
import * as v from '../server/lib/validate.ts';
import { makePlan, openTestDb, seedWorld } from './helpers.ts';

const fails = (fn: () => unknown, field?: string) =>
  assert.throws(
    fn,
    (e: unknown) =>
      e instanceof HttpError && e.status === 400 && (field === undefined || e.field === field),
  );

describe('request validation', () => {
  it('only accepts a JSON object and only the fields it expects', () => {
    for (const bad of [null, 5, 'x', [], undefined]) fails(() => v.asObject(bad));
    fails(() => v.only({ a: 1, b: 2 }, ['a']), 'b');
    assert.doesNotThrow(() => v.only({ a: 1 }, ['a', 'b']));
  });

  it('text: trims, requires, limits length and refuses control characters', () => {
    assert.equal(v.str({ n: '  Jane  ' }, 'n'), 'Jane');
    assert.equal(v.str({}, 'n', { optional: true }), '');
    fails(() => v.str({}, 'n'), 'n');
    fails(() => v.str({ n: 5 }, 'n'), 'n');
    fails(() => v.str({ n: ' ' }, 'n'), 'n');
    fails(() => v.str({ n: 'ab' }, 'n', { min: 3 }), 'n');
    fails(() => v.str({ n: 'x'.repeat(201) }, 'n'), 'n');
    fails(() => v.str({ n: 'bad\u0007text' }, 'n'), 'n');
    assert.equal(v.str({ n: 'line one\nline two' }, 'n'), 'line one\nline two');
  });

  it('enumerations are allow-lists', () => {
    assert.equal(v.oneOf({ k: 'cash' }, 'k', ['cash', 'bank'] as const), 'cash');
    fails(() => v.oneOf({ k: 'crypto' }, 'k', ['cash', 'bank'] as const), 'k');
    fails(() => v.oneOf({ k: 5 }, 'k', ['cash', 'bank'] as const), 'k');
  });

  it('amounts: whole shillings within the allowed range, never floats, strings or negatives', () => {
    assert.equal(v.kes({ a: 8000 }, 'a'), 8000);
    for (const bad of [1.5, '8000', -1, 0, Number.NaN, 10_000_001, undefined, null])
      fails(() => v.kes({ a: bad }, 'a'), 'a');
    assert.equal(v.kes({ a: 0 }, 'a', { min: 0 }), 0);
    fails(() => v.kes({ a: 600 }, 'a', { max: 500 }), 'a');
  });

  it('integers, dates, periods, ids and booleans', () => {
    assert.equal(v.int({ n: 5 }, 'n', 1, 10), 5);
    for (const bad of [0, 11, 1.2, '5']) fails(() => v.int({ n: bad }, 'n', 1, 10), 'n');
    assert.equal(v.date({ d: '2026-11-28' }, 'd'), '2026-11-28');
    assert.equal(v.date({}, 'd', { optional: true }), null);
    assert.equal(v.date({ d: '' }, 'd', { optional: true }), null);
    fails(() => v.date({ d: '2026-02-30' }, 'd'));
    assert.equal(v.period({ p: '2026-11' }, 'p'), '2026-11');
    fails(() => v.period({ p: '2026-13' }, 'p'));
    assert.equal(v.id('12'), 12);
    assert.equal(v.id(7), 7);
    for (const bad of ['0', '-1', 'x', '1.5', '99999999999999', 0, null]) fails(() => v.id(bad));
    assert.equal(v.bool({ b: true }, 'b'), true);
    fails(() => v.bool({ b: 'true' }, 'b'));
  });
});

describe('books check on writes that bypass the domain code', () => {
  it('a clean book passes', async () => {
    const db = await openTestDb();
    const w = await seedWorld(db);
    await makePlan(w);
    assert.deepEqual(verifyBooks(db).problems, []);
  });

  it('flags an allocation that has no journal entry behind it', async () => {
    const db = await openTestDb();
    const w = await seedWorld(db);
    const { planId } = await makePlan(w);
    const pay = insert(
      db,
      `INSERT INTO payments (plan_id, amount_kes, method, source_ref, received_at) VALUES (?, 500, 'mpesa_prompt', 'raw:1', 0)`,
      planId,
    );
    run(
      db,
      `INSERT INTO receipts (series, no, plan_id, payment_id, amount_kes, issued_at) VALUES ('R', 1, ?, ?, 500, 0)`,
      planId,
      pay,
    );
    const item = (
      db.prepare('SELECT id FROM schedule_items WHERE plan_id = ? AND seq = 1').get(planId) as {
        id: number;
      }
    ).id;
    run(
      db,
      'INSERT INTO allocations (payment_id, item_id, amount_kes, created_at) VALUES (?, ?, 500, 0)',
      pay,
      item,
    );
    const r = verifyBooks(db);
    assert.equal(r.ok, false);
    assert.match(r.problems.join(' '), /the journal says/);
  });

  it('flags a late fee that has no journal entry behind it', async () => {
    const db = await openTestDb();
    const w = await seedWorld(db);
    const { planId } = await makePlan(w);
    const item = (
      db.prepare('SELECT id FROM schedule_items WHERE plan_id = ? AND seq = 1').get(planId) as {
        id: number;
      }
    ).id;
    run(
      db,
      'INSERT INTO fees (plan_id, item_id, amount_kes, assessed_on, created_at) VALUES (?, ?, 100, ?, 0)',
      planId,
      item,
      '2026-12-08',
    );
    assert.match(verifyBooks(db).problems.join(' '), /the journal says/);
  });

  it('flags a gap in the receipt numbers', async () => {
    const db = await openTestDb();
    const w = await seedWorld(db);
    const { planId } = await makePlan(w);
    for (const [n, ref] of [
      [1, 'a'],
      [2, 'b'],
    ] as const) {
      const pay = insert(
        db,
        `INSERT INTO payments (plan_id, amount_kes, method, is_test, source_ref, received_at) VALUES (?, 1, 'sandbox_test', 1, ?, 0)`,
        planId,
        ref,
      );
      run(
        db,
        `INSERT INTO receipts (series, no, plan_id, payment_id, amount_kes, issued_at) VALUES ('T', ?, ?, ?, 1, 0)`,
        n,
        planId,
        pay,
      );
    }
    assert.equal(verifyBooks(db).ok, true);
    assert.throws(
      () =>
        run(
          db,
          `INSERT INTO receipts (series, no, plan_id, payment_id, amount_kes, issued_at) VALUES ('T', 9, ?, (SELECT id FROM payments LIMIT 1), 1, 0)`,
          planId,
        ),
      /gapless|UNIQUE/,
    );
  });
});
