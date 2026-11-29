import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  allocate,
  sumAllocated,
  type ExcessMode,
  type OpenFee,
  type OpenItem,
} from '../shared/allocation.ts';
import { addDays } from '../shared/time.ts';

const TODAY = '2026-06-15';

const feesArb = fc
  .array(fc.integer({ min: 1, max: 5_000 }), { maxLength: 4 })
  .map((xs): OpenFee[] =>
    xs.map((outstandingKes, i) => ({
      id: i + 1,
      outstandingKes,
      assessedOn: addDays('2026-05-01', i * 3),
    })),
  );
const itemsArb = fc
  .array(
    fc.record({
      offset: fc.integer({ min: -60, max: 120 }),
      outstandingKes: fc.integer({ min: 0, max: 50_000 }),
    }),
    { maxLength: 12 },
  )
  .map((rows): OpenItem[] =>
    rows.map((r, i) => ({
      id: i + 1,
      seq: i + 1,
      dueDate: addDays(TODAY, r.offset + i),
      outstandingKes: r.outstandingKes,
    })),
  );
const modeArb = fc.constantFrom<ExcessMode>('reduce_final', 'credit');
const payArb = fc.integer({ min: 0, max: 400_000 });

const run = (paymentKes: number, fees: OpenFee[], items: OpenItem[], excess: ExcessMode) =>
  allocate({ paymentKes, today: TODAY, fees, items, excess });

describe('allocation (property tests)', () => {
  it('allocations plus credit equal the payment, exactly', () => {
    fc.assert(
      fc.property(payArb, feesArb, itemsArb, modeArb, (p, f, i, m) => {
        const r = run(p, f, i, m);
        assert.equal(sumAllocated(r.allocations) + r.creditKes, p);
      }),
      { numRuns: 1000 },
    );
  });

  it('never allocates more than a fee or instalment owes, and every line is positive', () => {
    fc.assert(
      fc.property(payArb, feesArb, itemsArb, modeArb, (p, f, i, m) => {
        const r = run(p, f, i, m);
        for (const a of r.allocations) {
          assert.ok(Number.isSafeInteger(a.amountKes) && a.amountKes > 0);
          const owed =
            a.target === 'fee'
              ? f.find((x) => x.id === a.id)!.outstandingKes
              : i.find((x) => x.id === a.id)!.outstandingKes;
          assert.ok(a.amountKes <= owed);
        }
        const seen = new Set(r.allocations.map((a) => `${a.target}:${a.id}`));
        assert.equal(seen.size, r.allocations.length, 'one line per target');
      }),
    );
  });

  it('fees are cleared before any instalment gets a shilling', () => {
    fc.assert(
      fc.property(payArb, feesArb, itemsArb, modeArb, (p, f, i, m) => {
        const r = run(p, f, i, m);
        if (r.allocations.some((a) => a.target === 'item')) {
          for (const fee of f) {
            const got = r.allocations.find((a) => a.target === 'fee' && a.id === fee.id);
            assert.equal(got?.amountKes, fee.outstandingKes);
          }
        }
      }),
    );
  });

  it('due instalments are paid oldest first, and before anything not yet due', () => {
    fc.assert(
      fc.property(payArb, feesArb, itemsArb, modeArb, (p, f, i, m) => {
        const r = run(p, f, i, m);
        const paid = new Map(
          r.allocations.filter((a) => a.target === 'item').map((a) => [a.id, a.amountKes]),
        );
        const due = i
          .filter((x) => x.outstandingKes > 0 && x.dueDate <= TODAY)
          .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.seq - b.seq);
        let gap = false;
        for (const x of due) {
          const got = paid.get(x.id) ?? 0;
          if (gap)
            assert.equal(
              got,
              0,
              'a later due instalment is paid only after earlier ones are cleared',
            );
          if (got < x.outstandingKes) gap = true;
        }
        const notDuePaid = i.some((x) => x.dueDate > TODAY && (paid.get(x.id) ?? 0) > 0);
        if (notDuePaid) assert.equal(gap, false);
      }),
    );
  });

  it('credit mode never pays an instalment that is not yet due', () => {
    fc.assert(
      fc.property(payArb, feesArb, itemsArb, (p, f, i) => {
        const r = run(p, f, i, 'credit');
        for (const a of r.allocations.filter((x) => x.target === 'item'))
          assert.ok(i.find((x) => x.id === a.id)!.dueDate <= TODAY);
      }),
    );
  });

  it('reduce_final applies the excess to the last instalments backwards', () => {
    fc.assert(
      fc.property(payArb, itemsArb, (p, i) => {
        const r = run(p, [], i, 'reduce_final');
        const later = i
          .filter((x) => x.outstandingKes > 0 && x.dueDate > TODAY)
          .sort((a, b) => b.dueDate.localeCompare(a.dueDate) || b.seq - a.seq);
        const paid = new Map(r.allocations.map((a) => [a.id, a.amountKes]));
        let partial = false;
        for (const x of later) {
          const got = paid.get(x.id) ?? 0;
          if (partial)
            assert.equal(
              got,
              0,
              'an earlier future instalment is touched only after the later ones are cleared',
            );
          if (got < x.outstandingKes) partial = true;
        }
      }),
    );
  });

  it('an overpayment beyond everything owed is held as a visible credit, never negative', () => {
    fc.assert(
      fc.property(feesArb, itemsArb, modeArb, (f, i, m) => {
        const owed =
          f.reduce((s, x) => s + x.outstandingKes, 0) + i.reduce((s, x) => s + x.outstandingKes, 0);
        const r = run(owed + 1_234, f, i, m);
        if (m === 'reduce_final') assert.equal(r.creditKes, 1_234);
        assert.ok(r.creditKes >= 0);
      }),
    );
  });
});

describe('allocation (named cases from the brief)', () => {
  const items: OpenItem[] = [
    { id: 1, seq: 1, dueDate: '2026-06-01', outstandingKes: 2_500 },
    { id: 2, seq: 2, dueDate: '2026-06-08', outstandingKes: 2_500 },
    { id: 3, seq: 3, dueDate: '2026-06-22', outstandingKes: 2_500 },
    { id: 4, seq: 4, dueDate: '2026-06-29', outstandingKes: 2_500 },
  ];
  const fee: OpenFee = { id: 1, outstandingKes: 100, assessedOn: '2026-06-05' };

  it('a payment that covers a late fee only leaves the instalment untouched', () => {
    const r = run(100, [fee], items, 'credit');
    assert.deepEqual(r.allocations, [{ target: 'fee', id: 1, amountKes: 100 }]);
    assert.equal(r.creditKes, 0);
  });
  it('a payment larger than the fee clears the fee, then the oldest instalment', () => {
    const r = run(2_000, [fee], items, 'credit');
    assert.deepEqual(r.allocations, [
      { target: 'fee', id: 1, amountKes: 100 },
      { target: 'item', id: 1, amountKes: 1_900 },
    ]);
  });
  it('reduce_final: an overpayment lands on the final instalment first', () => {
    const r = run(2_500 + 2_500 + 3_000, [], items, 'reduce_final');
    assert.deepEqual(r.allocations, [
      { target: 'item', id: 1, amountKes: 2_500 },
      { target: 'item', id: 2, amountKes: 2_500 },
      { target: 'item', id: 4, amountKes: 2_500 },
      { target: 'item', id: 3, amountKes: 500 },
    ]);
  });
  it('credit: the same overpayment is held, visible, and the plan is not shortened', () => {
    const r = run(8_000, [], items, 'credit');
    assert.equal(r.creditKes, 3_000);
    assert.equal(r.allocations.length, 2);
  });
  it('a payment on a day when nothing is due is held as credit in credit mode', () => {
    const r = allocate({ paymentKes: 700, today: '2026-05-01', fees: [], items, excess: 'credit' });
    assert.deepEqual(r, { allocations: [], creditKes: 700 });
  });
  it('a zero payment allocates nothing; a negative or fractional one is refused', () => {
    assert.deepEqual(run(0, [fee], items, 'credit'), { allocations: [], creditKes: 0 });
    assert.throws(() => run(-1, [], items, 'credit'), RangeError);
    assert.throws(() => run(10.5, [], items, 'credit'), RangeError);
  });
  it('credit applied later uses the same rule: it pays what has fallen due', () => {
    const r = allocate({
      paymentKes: 3_000,
      today: '2026-06-22',
      fees: [],
      items: items.slice(2),
      excess: 'credit',
    });
    assert.deepEqual(r.allocations, [{ target: 'item', id: 3, amountKes: 2_500 }]);
    assert.equal(r.creditKes, 500);
  });
});
