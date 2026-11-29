import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  buildSchedule,
  depositFor,
  dueDateFor,
  totalOwedKes,
  validateTerms,
  type PlanTerms,
} from '../shared/schedule.ts';
import { addDays, addMonthsClamped, daysBetween, daysInMonth, periodOf } from '../shared/time.ts';

const termsArb: fc.Arbitrary<PlanTerms> = fc
  .record({
    cashPriceKes: fc.integer({ min: 100, max: 5_000_000 }),
    depositPercent: fc.integer({ min: 0, max: 95 }),
    planFeeKes: fc.integer({ min: 0, max: 200_000 }),
    instalments: fc.integer({ min: 1, max: 26 }),
    frequency: fc.constantFrom('weekly', 'monthly' as const),
    day: fc.integer({ min: 0, max: 365 * 4 }),
  })
  .map(({ day, ...t }) => ({ ...t, agreementDate: addDays('2024-01-01', day) }))
  .filter((t) => validateTerms(t) === null);

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('schedule generation (property tests)', () => {
  it('deposit plus the instalments equal the cash price plus the plan fee, exactly', () => {
    fc.assert(
      fc.property(termsArb, (t) => {
        const lines = buildSchedule(t);
        assert.equal(sum(lines.map((l) => l.amountKes)), totalOwedKes(t));
        assert.equal(sum(lines.map((l) => l.principalKes)), t.cashPriceKes);
        assert.equal(sum(lines.map((l) => l.feeKes)), t.planFeeKes);
      }),
      { numRuns: 1000 },
    );
  });

  it('every line is a positive whole number of shillings made of its parts', () => {
    fc.assert(
      fc.property(termsArb, (t) => {
        for (const l of buildSchedule(t)) {
          assert.ok(Number.isSafeInteger(l.amountKes) && l.amountKes > 0);
          assert.equal(l.amountKes, l.principalKes + l.feeKes);
        }
      }),
    );
  });

  it('the rounding remainder goes to the final instalment and nowhere else', () => {
    fc.assert(
      fc.property(termsArb, (t) => {
        const inst = buildSchedule(t).filter((l) => l.kind === 'instalment');
        const first = inst[0]!;
        for (const l of inst.slice(0, -1)) {
          assert.equal(l.principalKes, first.principalKes);
          assert.equal(l.feeKes, first.feeKes);
        }
        const last = inst[inst.length - 1]!;
        assert.ok(last.principalKes >= first.principalKes);
        assert.ok(last.principalKes - first.principalKes < t.instalments);
        assert.ok(last.feeKes - first.feeKes < t.instalments);
      }),
    );
  });

  it('due dates strictly increase, and the deposit is due on the agreement date', () => {
    fc.assert(
      fc.property(termsArb, (t) => {
        const lines = buildSchedule(t);
        for (let i = 1; i < lines.length; i += 1)
          assert.ok(lines[i]!.dueDate > lines[i - 1]!.dueDate);
        if (depositFor(t.cashPriceKes, t.depositPercent) > 0) {
          assert.equal(lines[0]!.kind, 'deposit');
          assert.equal(lines[0]!.dueDate, t.agreementDate);
        }
      }),
    );
  });

  it('is deterministic: the same terms give the same schedule', () => {
    fc.assert(fc.property(termsArb, (t) => assert.deepEqual(buildSchedule(t), buildSchedule(t))));
  });

  it('weekly instalments are exactly seven days apart', () => {
    fc.assert(
      fc.property(termsArb, (t) => {
        const inst = buildSchedule({ ...t, frequency: 'weekly' }).filter(
          (l) => l.kind === 'instalment',
        );
        for (let i = 1; i < inst.length; i += 1)
          assert.equal(daysBetween(inst[i - 1]!.dueDate, inst[i]!.dueDate), 7);
        assert.equal(daysBetween(t.agreementDate, inst[0]!.dueDate), 7);
      }),
    );
  });

  it('monthly instalments fall on the agreement day, or the last day of a short month', () => {
    fc.assert(
      fc.property(termsArb, (t) => {
        const day = Number(t.agreementDate.slice(8));
        const inst = buildSchedule({ ...t, frequency: 'monthly' }).filter(
          (l) => l.kind === 'instalment',
        );
        inst.forEach((l, i) => {
          const dueDay = Number(l.dueDate.slice(8));
          const month = periodOf(l.dueDate);
          assert.equal(dueDay, Math.min(day, daysInMonth(month)), `instalment ${i + 1}`);
        });
      }),
    );
  });
});

describe('month ends and leap years (exact examples)', () => {
  it('31 January steps to 28 February, then back to 31 March, without drifting', () => {
    assert.deepEqual(
      [1, 2, 3, 4].map((k) => dueDateFor('2026-01-31', k, 'monthly')),
      ['2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31'],
    );
  });
  it('29 February exists in a leap year only', () => {
    assert.equal(addMonthsClamped('2028-01-31', 1), '2028-02-29');
    assert.equal(addMonthsClamped('2027-01-31', 1), '2027-02-28');
    assert.equal(addMonthsClamped('2028-02-29', 12), '2029-02-28');
    assert.equal(addMonthsClamped('2028-02-29', 48), '2032-02-29');
  });
  it('crosses a year end', () => {
    assert.equal(addMonthsClamped('2026-11-30', 3), '2027-02-28');
    assert.equal(dueDateFor('2026-12-28', 2, 'weekly'), '2027-01-11');
  });
  it('every start date in four years keeps the clamp rule for all 26 months', () => {
    for (let d = 0; d < 365 * 4; d += 1) {
      const start = addDays('2024-01-01', d);
      for (let k = 1; k <= 26; k += 1) {
        const due = dueDateFor(start, k, 'monthly');
        const dueMonth = periodOf(due);
        assert.equal(Number(due.slice(8)), Math.min(Number(start.slice(8)), daysInMonth(dueMonth)));
      }
    }
  });
});

describe('the worked example from the brief', () => {
  it('KES 18,000 phone, 20 % deposit, 6 weekly instalments, KES 600 plan fee', () => {
    const t: PlanTerms = {
      cashPriceKes: 18_000,
      depositPercent: 20,
      planFeeKes: 600,
      instalments: 6,
      frequency: 'weekly',
      agreementDate: '2026-11-28',
    };
    const lines = buildSchedule(t);
    assert.equal(lines[0]!.amountKes, 3_600);
    assert.deepEqual(
      lines.slice(1).map((l) => l.amountKes),
      [2_500, 2_500, 2_500, 2_500, 2_500, 2_500],
    );
    assert.equal(sum(lines.map((l) => l.amountKes)), 18_600);
    assert.equal(lines[6]!.dueDate, '2027-01-09');
  });
  it('puts the remainder on the last instalment', () => {
    const lines = buildSchedule({
      cashPriceKes: 10_000,
      depositPercent: 10,
      planFeeKes: 100,
      instalments: 7,
      frequency: 'weekly',
      agreementDate: '2026-11-28',
    });
    // balance 9,000 / 7 = 1,285 r 5 ; fee 100 / 7 = 14 r 2
    assert.deepEqual(
      lines.slice(1).map((l) => l.amountKes),
      [1_299, 1_299, 1_299, 1_299, 1_299, 1_299, 1_300 + 6],
    );
    assert.equal(sum(lines.map((l) => l.amountKes)), 10_100);
  });
});

describe('term validation', () => {
  const ok: PlanTerms = {
    cashPriceKes: 18_000,
    depositPercent: 20,
    planFeeKes: 0,
    instalments: 6,
    frequency: 'weekly',
    agreementDate: '2026-11-28',
  };
  it('accepts good terms', () => assert.equal(validateTerms(ok), null));
  for (const [name, bad] of Object.entries({
    'a fractional price': { cashPriceKes: 100.5 },
    'a zero price': { cashPriceKes: 0 },
    'a negative fee': { planFeeKes: -1 },
    'a fractional deposit percent': { depositPercent: 12.5 },
    'a deposit of 96 percent': { depositPercent: 96 },
    'zero instalments': { instalments: 0 },
    'too many instalments': { instalments: 27 },
    'an unknown frequency': { frequency: 'daily' },
    'an impossible date': { agreementDate: '2026-02-30' },
    'a balance smaller than the instalments': {
      cashPriceKes: 30,
      depositPercent: 20,
      instalments: 26,
    },
    'a total over the maximum': { cashPriceKes: 10_000_000, planFeeKes: 1 },
  } as unknown as Record<string, Partial<PlanTerms>>)) {
    it(`refuses ${name}`, () => {
      assert.ok(validateTerms({ ...ok, ...bad } as PlanTerms));
      assert.throws(() => buildSchedule({ ...ok, ...bad } as PlanTerms), RangeError);
    });
  }
});
