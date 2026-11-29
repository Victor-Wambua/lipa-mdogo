import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { releaseState } from '../shared/release.ts';
import { planReschedule, MAX_SHIFT_DAYS } from '../shared/reschedule.ts';
import { settlementQuote } from '../shared/settlement.ts';
import {
  BUCKETS,
  bucketOf,
  collectionRate,
  daysLate,
  percentOf,
  summariseRisk,
} from '../shared/risk.ts';
import {
  addDays,
  nairobiDate,
  startOfNairobiDay,
  startOfWeek,
  weekdayIndex,
  formatDateLong,
} from '../shared/time.ts';
import { formatKes, parseKes, roundDiv } from '../shared/money.ts';
import { maskPhone, normalisePhone } from '../shared/phone.ts';

describe('release rules', () => {
  const base = { totalOwedKes: 18_600, settledKes: 0, depositSettled: false };
  it('deposit: released once the deposit is settled', () => {
    assert.equal(releaseState({ ...base, rule: 'deposit' }), 'held');
    assert.equal(
      releaseState({ ...base, rule: 'deposit', depositSettled: true, settledKes: 3_600 }),
      'released',
    );
  });
  it('half: needs the deposit and at least half of the total', () => {
    assert.equal(
      releaseState({ ...base, rule: 'half', depositSettled: true, settledKes: 9_299 }),
      'held',
    );
    assert.equal(
      releaseState({ ...base, rule: 'half', depositSettled: true, settledKes: 9_300 }),
      'released',
    );
    assert.equal(
      releaseState({ ...base, rule: 'half', depositSettled: false, settledKes: 12_000 }),
      'held',
    );
  });
  it('completion: only when everything is settled', () => {
    assert.equal(releaseState({ ...base, rule: 'completion', settledKes: 18_599 }), 'held');
    assert.equal(releaseState({ ...base, rule: 'completion', settledKes: 18_600 }), 'released');
  });
});

describe('settlement quote', () => {
  const items = [
    { dueDate: '2026-06-01', outstandingKes: 2_600, feeKes: 100 },
    { dueDate: '2026-06-22', outstandingKes: 2_600, feeKes: 100 },
    { dueDate: '2026-06-29', outstandingKes: 50, feeKes: 100 },
  ];
  const fees = [{ id: 1, outstandingKes: 100, assessedOn: '2026-06-05' }];
  it('without the waiver setting the customer pays everything owed', () => {
    const q = settlementQuote({ today: '2026-06-15', fees, items, waiveFutureFee: false });
    assert.deepEqual([q.owedKes, q.waiveKes, q.payKes], [5_350, 0, 5_350]);
  });
  it('with the setting, only unpaid plan fee on instalments not yet due is waived', () => {
    const q = settlementQuote({ today: '2026-06-15', fees, items, waiveFutureFee: true });
    assert.deepEqual(q.waivedPerItem, [0, 100, 50]);
    assert.equal(q.payKes, 5_200);
  });
  it('property: pay + waive = owed, and the waiver never exceeds the plan fee outstanding', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            d: fc.integer({ min: -30, max: 60 }),
            o: fc.integer({ min: 0, max: 9_000 }),
            f: fc.integer({ min: 0, max: 900 }),
          }),
          { maxLength: 10 },
        ),
        fc.boolean(),
        (rows, waive) => {
          const today = '2026-06-15';
          const q = settlementQuote({
            today,
            fees: [],
            items: rows.map((r) => ({
              dueDate: addDays(today, r.d),
              outstandingKes: r.o,
              feeKes: r.f,
            })),
            waiveFutureFee: waive,
          });
          assert.equal(q.payKes + q.waiveKes, q.owedKes);
          q.waivedPerItem.forEach((w, i) => assert.ok(w <= Math.min(rows[i]!.f, rows[i]!.o)));
          if (!waive) assert.equal(q.waiveKes, 0);
        },
      ),
    );
  });
});

describe('reschedule', () => {
  const items = [
    { id: 1, seq: 1, dueDate: '2026-06-01', outstandingKes: 0 },
    { id: 2, seq: 2, dueDate: '2026-06-08', outstandingKes: 2_500 },
    { id: 3, seq: 3, dueDate: '2026-06-15', outstandingKes: 2_500 },
    { id: 4, seq: 4, dueDate: '2026-06-22', outstandingKes: 0 },
    { id: 5, seq: 5, dueDate: '2026-06-29', outstandingKes: 2_500 },
  ];
  it('shifts the chosen instalment and every later unpaid one by the same days', () => {
    const r = planReschedule(items, 2, '2026-06-18', '2026-06-08');
    assert.ok(typeof r !== 'string');
    assert.equal(r.shiftDays, 10);
    assert.deepEqual(r.moves, [
      { id: 2, from: '2026-06-08', to: '2026-06-18' },
      { id: 3, from: '2026-06-15', to: '2026-06-25' },
      { id: 5, from: '2026-06-29', to: '2026-07-09' },
    ]);
  });
  for (const [name, id, date, today] of [
    ['an unknown instalment', 99, '2026-06-18', '2026-06-08'],
    ['an instalment already paid', 1, '2026-06-18', '2026-06-08'],
    ['a date in the past', 2, '2026-06-18', '2026-06-20'],
    ['a date that is not later', 2, '2026-06-08', '2026-06-08'],
    ['a move over the limit', 2, addDays('2026-06-08', MAX_SHIFT_DAYS + 1), '2026-06-08'],
  ] as const)
    it(`refuses ${name}`, () =>
      assert.equal(typeof planReschedule(items, id, date, today), 'string'));
  it('allows exactly the limit', () => {
    assert.equal(
      typeof planReschedule(items, 2, addDays('2026-06-08', MAX_SHIFT_DAYS), '2026-06-08'),
      'object',
    );
  });
});

describe('portfolio at risk', () => {
  it('buckets by days late from the due date', () => {
    assert.deepEqual([0, 1, 7, 8, 30, 31].map(bucketOf), [
      null,
      '1-7',
      '1-7',
      '8-30',
      '8-30',
      '30+',
    ]);
    assert.equal(daysLate('2026-06-10', '2026-06-08'), 0);
    assert.equal(daysLate('2026-06-01', '2026-06-08'), 7);
  });
  it('a plan sits in the bucket of its oldest overdue instalment, with its whole balance', () => {
    const s = summariseRisk([
      { outstandingKes: 10_000, oldestDaysLate: 0 },
      { outstandingKes: 6_000, oldestDaysLate: 3 },
      { outstandingKes: 4_000, oldestDaysLate: 12 },
      { outstandingKes: 20_000, oldestDaysLate: 45 },
    ]);
    assert.equal(s.totalOutstandingKes, 40_000);
    assert.deepEqual(s.buckets['1-7'], { plans: 1, outstandingKes: 6_000, percent: 15 });
    assert.deepEqual(s.buckets['8-30'], { plans: 1, outstandingKes: 4_000, percent: 10 });
    assert.deepEqual(s.buckets['30+'], { plans: 1, outstandingKes: 20_000, percent: 50 });
    assert.equal(s.atRiskKes, 30_000);
    assert.equal(s.atRiskPercent, 75);
  });
  it('property: buckets add up to the at-risk amount and never exceed the book', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            outstandingKes: fc.integer({ min: 0, max: 500_000 }),
            oldestDaysLate: fc.integer({ min: 0, max: 200 }),
          }),
          { maxLength: 30 },
        ),
        (plans) => {
          const s = summariseRisk(plans);
          assert.equal(
            BUCKETS.reduce((a, b) => a + s.buckets[b].outstandingKes, 0),
            s.atRiskKes,
          );
          assert.ok(s.atRiskKes <= s.totalOutstandingKes);
          assert.ok(s.atRiskPercent >= 0 && s.atRiskPercent <= 100);
        },
      ),
    );
  });
  it('empty book: no division by zero', () => {
    assert.equal(summariseRisk([]).atRiskPercent, 0);
    assert.equal(percentOf(5, 0), 0);
  });
  it('collection rate: nothing due is 100 percent; capped at 100', () => {
    assert.equal(collectionRate(0, 0), 100);
    assert.equal(collectionRate(20_000, 15_000), 75);
    assert.equal(collectionRate(1_000, 5_000), 100);
  });
});

describe('time at the Nairobi day boundary', () => {
  it('23:59:59 and 00:00:00 are different Nairobi days', () => {
    const midnight = startOfNairobiDay('2026-06-09');
    assert.equal(nairobiDate(midnight - 1), '2026-06-08');
    assert.equal(nairobiDate(midnight), '2026-06-09');
  });
  it('weekday and week start', () => {
    assert.equal(weekdayIndex('2026-11-28'), 5); // Saturday
    assert.equal(startOfWeek('2026-11-28'), '2026-11-23');
    assert.equal(startOfWeek('2026-11-23'), '2026-11-23');
    assert.equal(formatDateLong('2026-11-28'), 'Sat 28 Nov 2026');
  });
});

describe('money and phone input', () => {
  it('parses whole shillings and refuses cents, words and negatives', () => {
    assert.equal(parseKes('KES 18,000'), 18_000);
    assert.equal(parseKes('18000'), 18_000);
    for (const bad of ['18000.50', '-5', 'abc', '', '1e3']) assert.equal(parseKes(bad), null);
  });
  it('formats with the currency and grouping', () => assert.equal(formatKes(1_250), 'KES 1,250'));
  it('roundDiv rounds halves up and refuses bad input', () => {
    assert.equal(roundDiv(5, 2), 3);
    assert.equal(roundDiv(4, 2), 2);
    assert.throws(() => roundDiv(-1, 2), RangeError);
  });
  it('normalises Kenyan numbers and masks them', () => {
    for (const p of ['0712345678', '+254712345678', '254712345678', '0712 345 678'])
      assert.equal(normalisePhone(p), '254712345678');
    assert.equal(normalisePhone('0212345678'), null);
    assert.equal(normalisePhone('12345'), null);
    assert.equal(maskPhone('254712345678'), '2547****678');
  });
});
