import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { all, get, run, scalar } from '../server/db/core.ts';
import type { Db } from '../server/db/core.ts';
import { cancelPlan, createRequest, decideRequest, defaultPlan } from '../server/domain/changes.ts';
import { advanceDemoClock, createDemoClock } from '../server/domain/clock.ts';
import { runDay } from '../server/domain/day.ts';
import { recordPayment, refundCredit, waiveLateFee } from '../server/domain/ledger.ts';
import { creditBalance, feePositions, itemPositions, loadPlan } from '../server/domain/plans.ts';
import { handbackNote, listReminders, planDetail } from '../server/domain/reports.ts';
import { setReminderWording } from '../server/domain/setup.ts';
import { verifyBooks } from '../server/domain/books.ts';
import { startOfNairobiDay } from '../shared/time.ts';
import { ATTENDANT, ctxFor, makePlan, openTestDb, ref, seedWorld, type World } from './helpers.ts';

let db: Db;
let w: World;
let planId: number;
beforeEach(async () => {
  db = await openTestDb();
  w = await seedWorld(db);
  planId = (await makePlan(w)).planId;
});

const pay = (amountKes: number, p = planId) =>
  recordPayment(w.ctx, { planId: p, amountKes, method: 'mpesa_prompt', sourceRef: ref() });
const items = () => itemPositions(db, planId);
const fees = () => feePositions(db, planId);
const at = (date: string, hour = 12, minute = 0) => w.ctx.clock.set(date, hour, minute);
const books = () => assert.deepEqual(verifyBooks(db).problems, []);

describe('late fees, grace and the Nairobi day boundary', () => {
  it('instalment 1 is due 5 Dec with 2 grace days: no fee through 7 Dec, one fee from 8 Dec', () => {
    pay(3_600);
    for (const d of ['2026-12-05', '2026-12-06', '2026-12-07']) {
      at(d);
      assert.equal(runDay(w.ctx).feesAssessed, 0, d);
    }
    at('2026-12-08');
    const r = runDay(w.ctx);
    assert.equal(r.feesAssessed, 1);
    assert.equal(r.feesTotalKes, 100);
    assert.equal(fees()[0]!.assessedOn, '2026-12-08');
    books();
  });

  it('a payment at 23:59:59 on the last grace day is on time; one at 00:00 the next day is late', async () => {
    pay(3_600);
    w.ctx.clock.set('2026-12-07', 23, 59);
    w.ctx.clock.advance(59_999);
    pay(2_500);
    at('2026-12-08', 0, 5);
    assert.equal(runDay(w.ctx).feesAssessed, 0, 'paid before midnight: no fee');

    // a second world: the same payment at exactly 00:00:00
    db = await openTestDb();
    w = await seedWorld(db);
    planId = (await makePlan(w)).planId;
    pay(3_600);
    at('2026-12-08', 0, 0);
    pay(2_500);
    w.ctx.clock.advance(1);
    assert.equal(runDay(w.ctx).feesAssessed, 1, 'paid at 00:00:00: late, the fee stands');
    books();
  });

  it('a payment on the due date itself is never late', () => {
    pay(3_600);
    at('2026-12-05', 23, 59);
    pay(2_500);
    at('2026-12-10');
    assert.equal(runDay(w.ctx).feesAssessed, 0);
  });

  it('charges once per instalment: the same day twice, or later days, never add a second fee', () => {
    pay(3_600);
    at('2026-12-08');
    assert.equal(runDay(w.ctx).feesAssessed, 1);
    assert.equal(runDay(w.ctx).alreadyRun, true);
    at('2026-12-09');
    assert.equal(runDay(w.ctx).feesAssessed, 0);
    assert.equal(fees().length, 1);
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM days', [], 0), 2);
    books();
  });

  it('caps: every instalment missed gives per-instalment 100 and a total of 500, then nothing more', () => {
    pay(3_600);
    at('2027-03-01');
    const r = runDay(w.ctx);
    assert.equal(fees().length, 5, 'the sixth instalment gets no fee: the total cap is reached');
    assert.equal(r.feesTotalKes, 500);
    assert.ok(fees().every((f) => f.amountKes <= 100));
    assert.equal(
      fees().reduce((s, f) => s + f.amountKes, 0),
      500,
    );
    books();
  });

  it('a late fee never earns a late fee: fees point only at instalments, and the database refuses anything else', () => {
    pay(3_600);
    at('2026-12-08');
    runDay(w.ctx);
    const feeId = fees()[0]!.id;
    const deposit = items()[0]!.id;
    assert.throws(
      () =>
        run(
          db,
          'INSERT INTO fees (plan_id, item_id, amount_kes, assessed_on, created_at) VALUES (?,?,?,?,0)',
          planId,
          deposit,
          50,
          '2026-12-08',
        ),
      /only be charged on an instalment/,
    );
    const second = items()[2]!.id;
    assert.throws(
      () =>
        run(
          db,
          'INSERT INTO fees (plan_id, item_id, amount_kes, assessed_on, created_at) VALUES (?,?,?,?,0)',
          planId,
          second,
          101,
          '2026-12-16',
        ),
      /per-instalment cap/,
    );
    assert.throws(
      () =>
        run(
          db,
          'INSERT INTO fees (plan_id, item_id, amount_kes, assessed_on, created_at) VALUES (?,?,?,?,0)',
          planId,
          items()[1]!.id,
          100,
          '2026-12-08',
        ),
      /UNIQUE/,
    );
    assert.ok(feeId > 0);
  });

  it('the total cap is enforced by the database too', () => {
    for (let k = 1; k <= 5; k += 1)
      run(
        db,
        'INSERT INTO fees (plan_id, item_id, amount_kes, assessed_on, created_at) VALUES (?,?,100,?,0)',
        planId,
        items()[k]!.id,
        `2027-01-0${k}`,
      );
    assert.throws(
      () =>
        run(
          db,
          'INSERT INTO fees (plan_id, item_id, amount_kes, assessed_on, created_at) VALUES (?,?,1,?,0)',
          planId,
          items()[6]!.id,
          '2027-02-01',
        ),
      /total cap/,
    );
  });

  it('the guardrail limits the total cap to 10 percent of the cash price when the plan is created', async () => {
    db = await openTestDb();
    w = await seedWorld(db, {
      price: 1_000,
      template: {
        lateFeeCapTotalKes: 5_000,
        lateFeeFlatKes: 100,
        lateFeeCapInstalmentKes: 100,
        planFeeKes: 20,
      },
    });
    const p = await makePlan(w);
    assert.equal(loadPlan(db, p.planId).late_fee_cap_total_kes, 100);
  });

  it('assesses the same fees whether the job ran every day or once at the end (the cut-off decides, not the run time)', async () => {
    pay(3_600);
    pay(2_500);
    for (let d = 5; d <= 31; d += 1) {
      at(`2026-12-${String(d).padStart(2, '0')}`, 0, 5);
      runDay(w.ctx);
    }
    const daily = fees().map((f) => [f.itemSeq, f.amountKes, f.assessedOn]);
    db = await openTestDb();
    w = await seedWorld(db);
    planId = (await makePlan(w)).planId;
    pay(3_600);
    pay(2_500);
    at('2026-12-31', 0, 5);
    runDay(w.ctx);
    assert.deepEqual(
      fees().map((f) => [f.itemSeq, f.amountKes, f.assessedOn]),
      daily,
    );
  });

  it('does not charge fees on a defaulted or completed plan', () => {
    pay(3_600);
    at('2026-12-20');
    runDay(w.ctx);
    defaultPlan(w.ctx, planId, 'No payment and no answer for two weeks.');
    const before = fees().length;
    at('2027-02-20');
    runDay(w.ctx);
    assert.equal(fees().length, before);
    books();
  });

  it('a late fee can be waived by the owner with a reason, and the waiver is in the journal and audit log', () => {
    pay(3_600);
    at('2026-12-08');
    runDay(w.ctx);
    const f = fees()[0]!;
    assert.equal(waiveLateFee(w.ctx, f.id, 'Customer was in hospital'), 100);
    assert.equal(fees()[0]!.outstandingKes, 0);
    assert.throws(() => waiveLateFee(w.ctx, f.id, 'again'), { code: 'nothing_to_waive' });
    assert.equal(scalar(db, `SELECT COUNT(*) FROM audit_log WHERE action = 'fee.waive'`, [], 0), 1);
    books();
  });
});

describe('reschedule', () => {
  const request = (date: string, seq = 1, actor = ATTENDANT) =>
    createRequest(
      { ...w.ctx, actor },
      {
        planId,
        kind: 'reschedule',
        itemId: items()[seq]!.id,
        requestedDate: date,
        note: 'Salary is late',
      },
    );

  it('the owner approves: a new version, later unpaid instalments shift by the same days, the old version is kept', () => {
    pay(3_600);
    at('2026-12-03');
    const id = request('2026-12-12');
    const before = items().map((i) => i.dueDate);
    const r = decideRequest(w.ctx, { id, approve: true, note: 'OK once' });
    assert.equal(r.version, 2);
    const after = items().map((i) => i.dueDate);
    assert.equal(after[0], before[0]);
    after
      .slice(1)
      .forEach((d, i) =>
        assert.equal(
          d,
          new Date(Date.parse(`${before[i + 1]}T00:00:00Z`) + 7 * 86_400_000)
            .toISOString()
            .slice(0, 10),
        ),
      );
    const d = planDetail(w.ctx, planId);
    assert.equal(d.versions.length, 2);
    assert.equal(
      d.versions[0]!.dueDates[items()[1]!.id],
      before[1],
      'version 1 still says the agreed date',
    );
    assert.equal(d.summary.rescheduled, true);
    assert.equal(
      scalar(db, `SELECT COUNT(*) FROM audit_log WHERE action = 'plan.reschedule'`, [], 0),
      1,
    );
    books();
  });

  it('a reschedule after a late fee keeps the fee and does not charge a second one for the same instalment', () => {
    pay(3_600);
    at('2026-12-08');
    runDay(w.ctx);
    assert.equal(fees().length, 1);
    const id = request('2026-12-15');
    decideRequest(w.ctx, { id, approve: true, note: 'OK' });
    at('2026-12-20');
    runDay(w.ctx);
    assert.equal(fees().filter((f) => f.itemSeq === 1).length, 1);
    assert.equal(fees()[0]!.amountKes, 100);
    books();
  });

  it('refuses to approve a date that has since passed, and leaves the request waiting for the owner', () => {
    pay(3_600);
    const id = request('2026-12-08');
    at('2026-12-09');
    assert.throws(() => decideRequest(w.ctx, { id, approve: true, note: '' }), {
      field: 'requestedDate',
    });
    assert.equal(
      get<{ status: string }>(db, 'SELECT status FROM change_requests WHERE id = ?', id)!.status,
      'pending',
    );
    decideRequest(w.ctx, { id, approve: false, note: 'Please ask again' });
  });

  it('a request is decided once: a second approval, or two owners at once, cannot move the dates twice', () => {
    pay(3_600);
    const id = request('2026-12-12');
    decideRequest(w.ctx, { id, approve: true, note: '' });
    assert.throws(() => decideRequest(w.ctx, { id, approve: true, note: '' }), {
      code: 'already_decided',
    });
    assert.equal(
      scalar(db, 'SELECT COUNT(*) FROM plan_versions WHERE plan_id = ?', [planId], 0),
      2,
    );
  });

  it('refuses a second waiting request of the same kind, a paid instalment, and a date outside the limit', () => {
    at('2026-12-05');
    pay(3_600 + 2_500);
    assert.throws(() => request('2026-12-12', 1), { field: 'requestedDate' });
    assert.throws(
      () =>
        createRequest(w.ctx, {
          planId,
          kind: 'reschedule',
          itemId: items()[3]!.id,
          requestedDate: '2027-06-01',
          note: '',
        }),
      { field: 'requestedDate' },
    );
    request('2026-12-20', 2);
    assert.throws(() => request('2026-12-21', 2), { code: 'request_pending' });
  });
});

describe('early settlement', () => {
  it('shows the exact amount, and waives future plan fee only when the shop setting says so', async () => {
    pay(3_600);
    at('2026-12-06');
    const id = createRequest(w.ctx, { planId, kind: 'early_settlement', note: 'Got a bonus' });
    const r = decideRequest(w.ctx, { id, approve: true, note: '' });
    // not waived: the shop's setting is off in this world
    assert.equal(r.waiveKes, 0);
    assert.equal(r.payKes, 15_000);

    db = await openTestDb();
    w = await seedWorld(db, { waive: true });
    planId = (await makePlan(w)).planId;
    pay(3_600);
    at('2026-12-06');
    const id2 = createRequest(w.ctx, { planId, kind: 'early_settlement', note: '' });
    const r2 = decideRequest(w.ctx, { id: id2, approve: true, note: '' });
    assert.equal(
      r2.waiveKes,
      500,
      'instalment 1 has already fallen due, so its fee part stays; the other five are waived',
    );
    assert.equal(r2.payKes, 14_500);
    assert.equal(r2.validOn, '2026-12-06');
  });

  it('the waiver is applied by the payment that settles, and the plan completes with the journal intact', async () => {
    db = await openTestDb();
    w = await seedWorld(db, { waive: true });
    planId = (await makePlan(w)).planId;
    pay(3_600);
    at('2026-12-06');
    const id = createRequest(w.ctx, { planId, kind: 'early_settlement', note: '' });
    const q = decideRequest(w.ctx, { id, approve: true, note: '' });
    assert.equal(
      scalar(db, 'SELECT COUNT(*) FROM waivers', [], 0),
      0,
      'approval alone waives nothing',
    );
    const p = pay(q.payKes!);
    assert.equal(p.waivedKes, 500);
    assert.equal(loadPlan(db, planId).status, 'completed');
    assert.equal(creditBalance(db, planId), 0);
    assert.equal(
      get<{ status: string }>(db, 'SELECT status FROM change_requests WHERE id = ?', id)!.status,
      'done',
    );
    books();
  });

  it('a payment after the quote day is applied normally, with no waiver', async () => {
    db = await openTestDb();
    w = await seedWorld(db, { waive: true });
    planId = (await makePlan(w)).planId;
    pay(3_600);
    at('2026-12-06');
    const id = createRequest(w.ctx, { planId, kind: 'early_settlement', note: '' });
    const q = decideRequest(w.ctx, { id, approve: true, note: '' });
    at('2026-12-07');
    const p = pay(q.payKes!);
    assert.equal(p.waivedKes, 0);
    assert.equal(loadPlan(db, planId).status, 'active');
    assert.equal(
      items().reduce((s, i) => s + i.outstandingKes, 0),
      500,
    );
    books();
  });

  it('a payment smaller than the quote gets no waiver', async () => {
    db = await openTestDb();
    w = await seedWorld(db, { waive: true });
    planId = (await makePlan(w)).planId;
    pay(3_600);
    const id = createRequest(w.ctx, { planId, kind: 'early_settlement', note: '' });
    decideRequest(w.ctx, { id, approve: true, note: '' });
    assert.equal(pay(5_000).waivedKes, 0);
    assert.equal(scalar(db, 'SELECT COUNT(*) FROM waivers', [], 0), 0);
  });
});

describe('default, cancel and hand-back', () => {
  it('cannot default a plan in good standing; can once an instalment is past its grace days', () => {
    pay(3_600);
    at('2026-12-07');
    assert.throws(() => defaultPlan(w.ctx, planId, 'Not paying at all, ever.'), {
      code: 'not_in_default',
    });
    at('2026-12-08');
    defaultPlan(w.ctx, planId, 'No payment and no answer to calls.');
    assert.equal(loadPlan(db, planId).status, 'defaulted');
    assert.equal(
      scalar(db, `SELECT COUNT(*) FROM audit_log WHERE action = 'plan.default'`, [], 0),
      1,
    );
    books();
  });

  it('produces a hand-back note that says where the plan stands and promises nothing legal', () => {
    pay(3_600);
    at('2026-12-08');
    defaultPlan(w.ctx, planId, 'No payment and no answer to calls.');
    const note = handbackNote(w.ctx, planId);
    assert.equal(note.released, false);
    assert.match(note.lines.join(' '), /not a demand for payment/);
    assert.match(note.lines.join(' '), /not legal advice/);
    assert.throws(() => handbackNote(w.ctx, 999), { code: 'not_found' });
  });

  it('a defaulted plan can still be paid, and completes if paid in full', () => {
    pay(3_600);
    at('2026-12-08');
    defaultPlan(w.ctx, planId, 'No payment and no answer to calls.');
    const owed = items().reduce((s, i) => s + i.outstandingKes, 0);
    pay(owed);
    assert.equal(loadPlan(db, planId).status, 'completed');
    books();
  });

  it('cancels only a plan with nothing paid and no fees, and reverses its journal entry', async () => {
    cancelPlan(w.ctx, planId, 'Customer never came back with the deposit');
    assert.equal(loadPlan(db, planId).status, 'cancelled');
    books();
    const second = await makePlan(w, { productId: w.productId });
    pay(100, second.planId);
    assert.throws(() => cancelPlan(w.ctx, second.planId, 'nope'), { code: 'has_activity' });
  });
});

describe('credit', () => {
  it('a held credit can be handed back once, by the owner, and the books still balance', async () => {
    pay(18_600);
    pay(1_000);
    assert.equal(creditBalance(db, planId), 1_000);
    assert.equal(refundCredit(w.ctx, planId, 'Handed back in cash'), 1_000);
    assert.equal(creditBalance(db, planId), 0);
    assert.throws(() => refundCredit(w.ctx, planId, 'again'), { code: 'no_credit' });
    books();
  });
});

describe('reminders are drafts and are never sent', () => {
  it('drafts a due-soon and an overdue message from editable wording and marks nothing as sent', () => {
    pay(3_600);
    at('2026-12-03');
    runDay(w.ctx);
    let r = listReminders(w.ctx);
    assert.equal(r.drafts.filter((d) => d.kind === 'due_soon').length, 1);
    assert.match(r.drafts[0]!.body, /KES 2,500/);
    assert.match(r.drafts[0]!.body, /5 Dec 2026/);
    setReminderWording(
      w.ctx,
      'overdue',
      'Dear {name}, KES {amount} is late by {days} days ({plan}).',
    );
    at('2026-12-12');
    runDay(w.ctx);
    r = listReminders(w.ctx);
    const overdue = r.drafts.find((d) => d.kind === 'overdue')!;
    assert.match(overdue.body, /^Dear Test, KES 2,500 is late by 7 days \(P0001\)\.$/);
    assert.deepEqual(
      all(db, `SELECT name FROM pragma_table_info('reminders') WHERE name LIKE '%sent%'`),
      [],
    );
    assert.throws(() => setReminderWording(w.ctx, 'overdue', 'short'), { field: 'overdue' });
  });
});

describe('the labelled demo clock', () => {
  it('moves forward by whole days, runs the day job, survives a reload, and shows lateness', () => {
    pay(3_600);
    const real = startOfNairobiDay('2026-11-28') + 12 * 3_600_000;
    const clock = createDemoClock(db, () => real);
    const ctx = { ...w.ctx, now: clock.now };
    const r = advanceDemoClock(ctx, clock, 10);
    assert.equal(r.today, '2026-12-08');
    assert.equal(r.day.feesAssessed, 1);
    assert.equal(createDemoClock(db, () => real).offsetDays(), 10, 'stored in the database');
    assert.equal(
      scalar(db, `SELECT COUNT(*) FROM audit_log WHERE action = 'clock.advance'`, [], 0),
      1,
    );
  });

  it('refuses zero, negative, fractional, too large and beyond-the-limit moves', () => {
    const clock = createDemoClock(db, w.ctx.now);
    const ctx = { ...w.ctx, now: clock.now };
    for (const bad of [0, -1, 1.5, 121])
      assert.throws(() => advanceDemoClock(ctx, clock, bad), { field: 'days' });
    for (let i = 0; i < 3; i += 1) advanceDemoClock(ctx, clock, 120);
    assert.throws(() => advanceDemoClock(ctx, clock, 100), { code: 'clock_limit' });
  });
});
