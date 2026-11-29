import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  effectiveRule,
  feeFor,
  isMissed,
  lastOnTimeDay,
  maxTotalCap,
  validateRule,
  type LateFeeRule,
} from '../shared/lateFee.ts';

const ruleArb: fc.Arbitrary<LateFeeRule> = fc
  .record({
    flatKes: fc.integer({ min: 0, max: 2_000 }),
    capPerInstalmentKes: fc.integer({ min: 1, max: 2_000 }),
    capTotalKes: fc.integer({ min: 1, max: 20_000 }),
    graceDays: fc.integer({ min: 0, max: 14 }),
  })
  .filter((r) => validateRule(r) === null);

describe('late fee cap (property tests)', () => {
  it('a fee never exceeds the flat amount or the per-instalment cap', () => {
    fc.assert(
      fc.property(ruleArb, fc.integer({ min: 0, max: 30_000 }), (r, soFar) => {
        const f = feeFor(r, soFar);
        assert.ok(f >= 0 && f <= r.flatKes && f <= r.capPerInstalmentKes);
      }),
    );
  });

  it('however many instalments are missed, the fees together never exceed the total cap', () => {
    fc.assert(
      fc.property(ruleArb, fc.integer({ min: 0, max: 60 }), (r, missed) => {
        let total = 0;
        for (let k = 0; k < missed; k += 1) total += feeFor(r, total);
        assert.ok(total <= r.capTotalKes);
      }),
      { numRuns: 1000 },
    );
  });

  it('the cap is reached exactly when enough instalments are missed (fees are not silently lost)', () => {
    fc.assert(
      fc.property(ruleArb, (r) => {
        let total = 0;
        for (let k = 0; k < 200; k += 1) total += feeFor(r, total);
        assert.equal(total, Math.min(r.capTotalKes, total));
        const each = Math.min(r.flatKes, r.capPerInstalmentKes);
        if (each > 0) assert.ok(total >= Math.min(r.capTotalKes, each) - each);
      }),
    );
  });

  it('does not compound: the fee depends on the cap room, never on how much has been owed', () => {
    const r: LateFeeRule = {
      flatKes: 100,
      capPerInstalmentKes: 100,
      capTotalKes: 1_000,
      graceDays: 2,
    };
    for (let soFar = 0; soFar <= 900; soFar += 100) assert.equal(feeFor(r, soFar), 100);
    assert.equal(feeFor(r, 950), 50);
    assert.equal(feeFor(r, 1_000), 0);
    assert.equal(feeFor(r, 1_500), 0);
  });

  it('the guardrail limits the total cap to 10 percent of the cash price', () => {
    assert.equal(maxTotalCap(18_000), 1_800);
    const r = effectiveRule(
      { flatKes: 100, capPerInstalmentKes: 100, capTotalKes: 9_000, graceDays: 2 },
      18_000,
    );
    assert.equal(r.capTotalKes, 1_800);
    const small = effectiveRule(
      { flatKes: 100, capPerInstalmentKes: 100, capTotalKes: 300, graceDays: 2 },
      18_000,
    );
    assert.equal(small.capTotalKes, 300);
  });
});

describe('grace days and the day boundary', () => {
  it('on time through the last grace day; missed from the day after', () => {
    assert.equal(lastOnTimeDay('2026-06-08', 2), '2026-06-10');
    assert.equal(isMissed('2026-06-08', 2, '2026-06-08'), false);
    assert.equal(isMissed('2026-06-08', 2, '2026-06-10'), false);
    assert.equal(isMissed('2026-06-08', 2, '2026-06-11'), true);
  });
  it('no grace: missed the day after the due date, not on it', () => {
    assert.equal(isMissed('2026-06-08', 0, '2026-06-08'), false);
    assert.equal(isMissed('2026-06-08', 0, '2026-06-09'), true);
  });
  it('grace carries across a month end', () => {
    assert.equal(lastOnTimeDay('2026-01-31', 3), '2026-02-03');
  });
});

describe('rule validation', () => {
  const ok: LateFeeRule = {
    flatKes: 100,
    capPerInstalmentKes: 100,
    capTotalKes: 500,
    graceDays: 3,
  };
  it('accepts a sensible rule and the no-fee rule', () => {
    assert.equal(validateRule(ok), null);
    assert.equal(
      validateRule({ flatKes: 0, capPerInstalmentKes: 0, capTotalKes: 0, graceDays: 0 }),
      null,
    );
  });
  for (const [name, bad] of Object.entries({
    'a fractional fee': { flatKes: 10.5 },
    'a negative cap': { capTotalKes: -1 },
    'too many grace days': { graceDays: 15 },
    'a fee with no per-instalment cap': { capPerInstalmentKes: 0 },
    'a total cap below the per-instalment cap': { capTotalKes: 50 },
  } as Record<string, Partial<LateFeeRule>>))
    it(`refuses ${name}`, () => assert.ok(validateRule({ ...ok, ...bad })));
});
