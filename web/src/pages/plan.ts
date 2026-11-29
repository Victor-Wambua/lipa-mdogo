import type { PlanDetail } from '../../../server/domain/reports.ts';
import { RELEASE_LABEL } from '../../../shared/release.ts';
import { parseKes } from '../../../shared/money.ts';
import { addDays } from '../../../shared/time.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import {
  buildForm,
  button,
  dataTable,
  kv,
  ladder,
  notice,
  openDialog,
  pageHead,
  status,
} from '../lib/components.ts';
import { h, nextId, replace } from '../lib/dom.ts';
import { formatDate, formatDateLong, formatDateTime, formatKes, plural } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { allowed, current } from '../lib/session.ts';
import { S } from '../strings.ts';
import { payPanel } from './pay.ts';
import { planStateCell } from './plans.ts';

const P = S.plan;
type Item = PlanDetail['items'][number];

const itemLabel = (i: Item): string => (i.kind === 'deposit' ? P.deposit : P.instalment(i.seq));

function stateWord(i: Item): HTMLElement {
  const kind = { paid: 'ok', late: 'bad', due: 'warn', upcoming: 'info' } as const;
  return h(
    'span',
    null,
    status(kind[i.state], P.states[i.state]),
    i.paidKes > 0 && i.outstandingKes > 0 ? h('span', { class: 'muted' }, ` ${P.partPaid}`) : null,
  );
}

function scheduleTable(d: PlanDetail): HTMLElement {
  return dataTable({
    caption: P.scheduleCaption,
    hideCaption: true,
    wide: true,
    rows: d.items,
    columns: [
      { label: P.colNo, rowHeader: true, cell: (i) => itemLabel(i) },
      {
        label: P.colDue,
        cell: (i) =>
          h(
            'span',
            null,
            formatDate(i.dueDate),
            i.moved
              ? h('small', { class: 'muted block' }, P.moved(formatDate(i.originalDueDate)))
              : null,
          ),
      },
      { label: P.colAmount, num: true, cell: (i) => formatKes(i.amountKes) },
      { label: P.colPaid, num: true, cell: (i) => formatKes(i.paidKes + i.waivedKes) },
      { label: P.colLeft, num: true, cell: (i) => formatKes(i.outstandingKes) },
      { label: P.colState, cell: (i) => stateWord(i) },
    ],
    footer: [
      h(
        'tr',
        { class: 'is-total' },
        h('th', { scope: 'row', colspan: 2 }, P.total),
        h('td', { class: 'num' }, formatKes(d.terms.totalOwedKes)),
        h(
          'td',
          { class: 'num' },
          formatKes(d.items.reduce((s, i) => s + i.paidKes + i.waivedKes, 0)),
        ),
        h('td', { class: 'num' }, formatKes(d.items.reduce((s, i) => s + i.outstandingKes, 0))),
        h('td'),
      ),
    ],
  });
}

function whatIf(planId: number): HTMLElement {
  const id = nextId('wi');
  const out = h('div', { 'aria-live': 'polite', class: 'stack-s' });
  const err = h('p', { class: 'field-error', hidden: true, id: `${id}-err` });
  const input = h('input', {
    id,
    type: 'text',
    inputmode: 'numeric',
    autocomplete: 'off',
    enterkeyhint: 'go',
    'aria-describedby': `${id}-err`,
  });
  const run = async (e: Event) => {
    e.preventDefault();
    err.hidden = true;
    input.removeAttribute('aria-invalid');
    const n = parseKes(input.value);
    if (n === null || n < 1) {
      err.textContent = S.errors.wholeShillings;
      err.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    const r = await api.get<{
      lines: { label: string; amountKes: number; leftKes: number }[];
      creditKes: number;
      outstandingAfterKes: number;
    }>(`/api/plans/${planId}/what-if?amount=${n}`);
    replace(
      out,
      r.lines.length
        ? h(
            'ul',
            null,
            ...r.lines.map((l) =>
              h('li', null, P.whatIfLine(l.label, formatKes(l.amountKes), formatKes(l.leftKes))),
            ),
          )
        : null,
      r.creditKes > 0 ? h('p', null, P.whatIfCredit(formatKes(r.creditKes))) : null,
      h('p', null, h('strong', null, P.whatIfLeft(formatKes(r.outstandingAfterKes)))),
    );
  };
  return h(
    'section',
    { class: 'stack-s', 'aria-labelledby': `${id}-h` },
    h('h2', { id: `${id}-h` }, P.whatIf),
    h('p', { class: 'muted' }, P.whatIfLead),
    h(
      'form',
      { class: 'form', novalidate: true, onsubmit: run },
      h(
        'div',
        { class: 'field' },
        h('label', { for: id }, P.whatIfAmount),
        h('div', { class: 'input-prefix' }, h('span', { 'aria-hidden': 'true' }, 'KES'), input),
        err,
      ),
      h('div', { class: 'cluster' }, button(P.whatIfGo, { type: 'submit' })),
    ),
    out,
  );
}

function moveDialog(d: PlanDetail): void {
  const open = d.items.filter((i) => i.outstandingKes > 0);
  const first = open[0];
  openDialog(P.requestMove, (close) => {
    const form = buildForm({
      name: P.requestMove,
      submitLabel: P.moveSend,
      fields: [
        {
          name: 'itemId',
          label: P.moveWhich,
          kind: 'select',
          required: true,
          options: open.map((i) => ({
            value: String(i.id),
            label: `${itemLabel(i)}, due ${formatDate(i.dueDate)}`,
          })),
        },
        {
          name: 'requestedDate',
          label: P.moveDate,
          kind: 'date',
          required: true,
          value: first ? addDays(first.dueDate, 7) : '',
          hint: 'A later date, up to 60 days after the current one.',
        },
        { name: 'note', label: P.moveNote, kind: 'textarea', maxlength: 300 },
      ],
      onSubmit: async (v, key) => {
        await api.post(
          `/api/plans/${d.summary.id}/requests`,
          {
            kind: 'reschedule',
            itemId: Number(v.itemId),
            requestedDate: v.requestedDate,
            note: v.note,
          },
          key,
        );
        close();
        toast(P.moveDone);
        refresh();
      },
      cancel: { label: S.common.cancel, onclick: close },
    });
    // The suggested date follows the payment chosen: a week after it falls due.
    form.field('itemId').input.addEventListener('change', (e) => {
      const chosen = open.find((i) => String(i.id) === (e.target as HTMLSelectElement).value);
      if (chosen) form.set('requestedDate', addDays(chosen.dueDate, 7));
    });
    return [h('p', { class: 'muted' }, P.moveLead), form.el];
  });
}

function settleDialog(d: PlanDetail): void {
  openDialog(P.requestSettle, (close) => {
    const form = buildForm({
      name: P.requestSettle,
      submitLabel: P.settleSend,
      fields: [{ name: 'note', label: P.settleNote, kind: 'textarea', maxlength: 300 }],
      onSubmit: async (v, key) => {
        await api.post(
          `/api/plans/${d.summary.id}/requests`,
          { kind: 'early_settlement', note: v.note },
          key,
        );
        close();
        toast(P.settleDone);
        refresh();
      },
      cancel: { label: S.common.cancel, onclick: close },
    });
    const q = d.settlement;
    return [
      h('p', { class: 'muted' }, P.settleLead),
      q
        ? h(
            'p',
            null,
            h('strong', null, `${P.settleQuote}: `),
            P.settleQuoteLine(formatKes(q.payKes), q.waiveKes > 0 ? formatKes(q.waiveKes) : ''),
          )
        : null,
      form.el,
    ];
  });
}

function textDialog(
  title: string,
  lead: string,
  field: string,
  label: string,
  hint: string,
  min: number,
  submit: string,
  run: (text: string, key: string) => Promise<string>,
  danger = false,
): void {
  openDialog(title, (close) => {
    const form = buildForm({
      name: title,
      submitLabel: submit,
      fields: [
        {
          name: field,
          label,
          kind: 'textarea',
          required: true,
          hint,
          maxlength: 300,
          validate: (v) => (v.length < min ? `Write at least ${min} characters.` : null),
        },
      ],
      onSubmit: async (v, key) => {
        const done = await run(v[field] as string, key);
        close();
        toast(done);
        refresh();
      },
      cancel: { label: S.common.cancel, onclick: close },
    });
    return [h('p', { class: danger ? 'notice notice--warn' : 'muted' }, lead), form.el];
  });
}

function feesTable(d: PlanDetail, canWaive: boolean): HTMLElement {
  return dataTable({
    caption: P.feesCaption,
    hideCaption: true,
    rows: d.fees,
    empty: h('p', { class: 'muted' }, P.noFees),
    columns: [
      { label: P.colNo, rowHeader: true, cell: (f) => P.lateFeeFor(f.itemSeq) },
      { label: P.colDate, cell: (f) => formatDate(f.assessedOn) },
      { label: P.colAmount, num: true, cell: (f) => formatKes(f.amountKes) },
      { label: P.colPaid, num: true, cell: (f) => formatKes(f.paidKes) },
      {
        label: P.colLeft,
        num: true,
        cell: (f) =>
          f.waivedKes > 0
            ? `${formatKes(f.outstandingKes)} (${P.feeWaived} ${formatKes(f.waivedKes)})`
            : formatKes(f.outstandingKes),
      },
      {
        label: '',
        cell: (f) =>
          canWaive && f.outstandingKes > 0
            ? button(P.waiveFee, {
                small: true,
                ariaLabel: `${P.waiveFee}: ${P.lateFeeFor(f.itemSeq)}`,
                onclick: () =>
                  textDialog(
                    P.waiveFee,
                    `${P.lateFeeFor(f.itemSeq)}: ${formatKes(f.outstandingKes)}.`,
                    'reason',
                    P.waiveReason,
                    P.waiveHint,
                    3,
                    P.waiveConfirm,
                    async (text, key) => {
                      await api.post(`/api/fees/${f.id}/waive`, { reason: text }, key);
                      return P.waiveDone;
                    },
                  ),
              })
            : null,
      },
    ],
  });
}

function paymentsTable(d: PlanDetail): HTMLElement {
  return dataTable({
    caption: P.paymentsCaption,
    hideCaption: true,
    rows: d.payments,
    empty: h('p', { class: 'muted' }, P.noPayments),
    columns: [
      { label: P.colDate, rowHeader: true, cell: (p) => formatDateTime(p.receivedAt) },
      { label: P.colReceipt, cell: (p) => h('a', { href: `#/receipt/${p.id}` }, p.receiptNo) },
      { label: P.colAmount, num: true, cell: (p) => formatKes(p.amountKes) },
      {
        label: P.colMethod,
        cell: (p) => (p.isTest ? `${P.prompt}, ${P.testLabel}` : P.prompt),
      },
      {
        label: P.colApplied,
        cell: (p) =>
          p.isTest
            ? '–'
            : p.creditKes > 0
              ? `${formatKes(p.allocatedKes)}; ${P.creditHeld(formatKes(p.creditKes))}`
              : formatKes(p.allocatedKes),
      },
    ],
  });
}

function requestsTable(d: PlanDetail): HTMLElement {
  const itemSeq = (id: number | null) => d.items.find((i) => i.id === id);
  return dataTable({
    caption: P.requestsCaption,
    hideCaption: true,
    rows: d.requests,
    columns: [
      { label: P.requestsTitle, rowHeader: true, cell: (r) => P.reqKind[r.kind] },
      {
        label: 'Detail',
        cell: (r) => {
          if (r.kind === 'reschedule') {
            const it = itemSeq(r.item_id);
            return P.reqMove(
              it ? itemLabel(it) : 'A payment',
              formatDate(r.requested_date as string),
            );
          }
          return r.settle_pay_kes !== null
            ? `Pay ${formatKes(r.settle_pay_kes)} on ${formatDate(r.valid_on as string)}`
            : r.note || '–';
        },
      },
      {
        label: P.colState,
        cell: (r) =>
          status(
            r.status === 'pending' ? 'warn' : r.status === 'rejected' ? 'bad' : 'ok',
            P.reqStatus[r.status],
          ),
      },
    ],
  });
}

export async function planPage(id: number, query: URLSearchParams): Promise<RenderResult> {
  const d = await api.get<PlanDetail>(`/api/plans/${id}`);
  const me = current();
  const today = me?.today ?? '';
  const s = d.summary;
  const isCustomer = me?.user.role === 'customer';
  const live = s.status === 'active' || s.status === 'defaulted';
  const canPay = allowed('pay.start') && live && s.totals.outstandingKes > 0;
  const dueNowKes =
    d.fees.reduce((a, f) => a + f.outstandingKes, 0) +
    d.items.filter((i) => i.dueDate <= today).reduce((a, i) => a + i.outstandingKes, 0);
  const title = P.titleFor(s.code, s.customerName);
  const next = s.nextDue;

  // ---- documents --------------------------------------------------------------------------------
  const docs: HTMLElement[] = [
    h('a', { class: 'btn', href: `#/statement/${id}` }, P.statement),
    h('a', { class: 'btn', href: `#/agreement/${id}` }, P.agreementDoc),
  ];
  if (s.status === 'completed')
    docs.push(h('a', { class: 'btn', href: `#/certificate/${id}` }, P.certificate));
  if (s.status === 'defaulted' && !isCustomer)
    docs.push(h('a', { class: 'btn', href: `#/handback/${id}` }, P.handback));

  // ---- plain words for the customer -----------------------------------------------------------------
  const lateItem = d.items.find((i) => i.outstandingKes > 0 && i.dueDate < today);
  const plain = isCustomer
    ? h(
        'section',
        { class: 'panel stack-s', 'aria-labelledby': 'plain-h' },
        h('h2', { id: 'plain-h' }, P.customerExplain),
        h(
          'p',
          null,
          P.customerLine1(
            formatKes(d.terms.totalOwedKes),
            formatKes(d.items[0]?.kind === 'deposit' ? (d.items[0] as Item).amountKes : 0),
          ),
        ),
        s.status === 'completed'
          ? h('p', null, P.customerDone)
          : lateItem
            ? h(
                'p',
                null,
                h(
                  'strong',
                  null,
                  P.customerLate(
                    formatKes(
                      d.items
                        .filter((i) => i.dueDate < today)
                        .reduce((a, i) => a + i.outstandingKes, 0),
                    ),
                    s.oldestDaysLate,
                  ),
                ),
              )
            : next
              ? h(
                  'p',
                  null,
                  P.customerNext(formatKes(next.outstandingKes), formatDateLong(next.dueDate)),
                )
              : null,
        s.totals.creditKes > 0
          ? h('p', null, P.customerCredit(formatKes(s.totals.creditKes)))
          : null,
      )
    : null;

  // ---- state note --------------------------------------------------------------------------------------
  const note =
    s.status === 'defaulted'
      ? notice('bad', P.status.defaulted, P.defaultedNote(d.statusReason))
      : s.status === 'cancelled'
        ? notice('info', P.status.cancelled, P.cancelledNote(d.statusReason))
        : s.status === 'completed'
          ? notice('ok', P.status.completed, P.completedNote)
          : null;

  // ---- settlement approved for today --------------------------------------------------------------------
  const approved = d.settlementApproved;
  const settleBox =
    approved && s.status === 'active'
      ? h(
          'section',
          { class: 'notice notice--ok stack-s', 'aria-labelledby': 'settle-h' },
          h('strong', { id: 'settle-h' }, P.requestSettle),
          h('p', null, P.settleApproved(formatKes(approved.payKes), formatDate(approved.validOn))),
          approved.waiveKes > 0
            ? h('p', null, P.settleApprovedWaive(formatKes(approved.waiveKes)))
            : null,
        )
      : null;

  let payBlock: HTMLElement | null = null;
  if (canPay) {
    const holder = h('div');
    payBlock = h(
      'details',
      { class: 'fold', open: isCustomer || query.get('pay') === '1' || approved !== null },
      h('summary', null, approved ? P.payExact : P.pay),
      holder,
    );
    void payPanel({
      planId: id,
      planCode: s.code,
      owedKes: s.totals.outstandingKes,
      dueNowKes,
      ...(approved ? { presetKes: approved.payKes } : {}),
    }).then((el) => holder.append(el));
  }

  // ---- owner / counter actions ------------------------------------------------------------------------------
  const actions: HTMLElement[] = [];
  if (live && allowed('request.create') && s.status === 'active' && s.totals.outstandingKes > 0) {
    actions.push(
      button(P.requestMove, { onclick: () => moveDialog(d) }),
      button(P.requestSettle, { onclick: () => settleDialog(d) }),
    );
  }
  const canDefault =
    allowed('plan.default') &&
    s.status === 'active' &&
    d.items.some((i) => i.outstandingKes > 0 && i.dueDate < today);
  const canCancel =
    allowed('plan.cancel') &&
    s.status === 'active' &&
    d.payments.filter((p) => !p.isTest).length === 0 &&
    d.fees.length === 0;
  const ownerActions: HTMLElement[] = [];
  if (canDefault)
    ownerActions.push(
      button(P.defaultAction, {
        kind: 'danger',
        onclick: () =>
          textDialog(
            P.defaultAction,
            P.defaultLead,
            'reason',
            P.defaultReason,
            P.defaultHint,
            10,
            P.defaultConfirm,
            async (text, key) => {
              await api.post(`/api/plans/${id}/default`, { reason: text }, key);
              return P.defaultDone;
            },
            true,
          ),
      }),
    );
  if (canCancel)
    ownerActions.push(
      button(P.cancelAction, {
        kind: 'danger',
        onclick: () =>
          textDialog(
            P.cancelAction,
            P.cancelLead,
            'reason',
            P.cancelReason,
            'At least 3 characters.',
            3,
            P.cancelConfirm,
            async (text, key) => {
              await api.post(`/api/plans/${id}/cancel`, { reason: text }, key);
              return P.cancelDone;
            },
            true,
          ),
      }),
    );

  const terms = d.terms;
  const termRows: [string, string][] = [
    [P.cashPrice, formatKes(terms.cashPriceKes)],
    [P.planFee, formatKes(terms.planFeeKes)],
    [P.total, formatKes(terms.totalOwedKes)],
    ['Deposit', `${terms.depositPercent}% of the cash price`],
    [
      'Instalments',
      `${plural(terms.instalments, terms.frequency === 'weekly' ? 'weekly instalment' : 'monthly instalment')}`,
    ],
    ['Grace days', String(terms.graceDays)],
    [
      'Late fee',
      terms.lateFeeFlatKes > 0
        ? `${formatKes(Math.min(terms.lateFeeFlatKes, terms.capPerInstalmentKes))} once per missed instalment; at most ${formatKes(terms.capPerInstalmentKes)} each and ${formatKes(terms.capTotalKes)} in total`
        : 'None',
    ],
    [P.release, RELEASE_LABEL[terms.release as keyof typeof RELEASE_LABEL]],
    [
      'Extra money',
      terms.excessMode === 'reduce_final' ? 'Reduces the last instalments' : 'Held as credit',
    ],
    ['Plan', terms.templateName],
  ];

  const root = h(
    'div',
    { class: 'stack-l' },
    pageHead(
      title,
      `${s.productName} · agreed ${formatDate(s.agreementDate)} · ${s.phoneMasked}`,
      ...docs,
    ),
    note,
    plain,
    h(
      'section',
      { class: 'stack-s', 'aria-label': 'Where the plan stands' },
      h(
        'dl',
        { class: 'glance' },
        h('div', null, h('dt', null, P.owed), h('dd', null, formatKes(s.totals.outstandingKes))),
        h(
          'div',
          null,
          h('dt', null, P.paid),
          h('dd', null, formatKes(s.totals.paidKes + s.totals.waivedKes)),
        ),
        h(
          'div',
          null,
          h('dt', null, P.total),
          h(
            'dd',
            null,
            formatKes(terms.totalOwedKes),
            s.totals.lateFeesKes > 0
              ? h('small', null, `+ ${formatKes(s.totals.lateFeesKes)} ${P.lateFees.toLowerCase()}`)
              : null,
          ),
        ),
      ),
      h(
        'div',
        { class: 'cluster' },
        planStateCell(s),
        next && live
          ? h(
              'span',
              null,
              `${P.next}: ${formatKes(next.outstandingKes)} ${S.plans.dueOn(formatDate(next.dueDate))}`,
            )
          : null,
      ),
      ladder(s.ladder),
      h('p', { class: 'hint' }, s.release === 'released' ? P.releaseDone : P.releaseHeld),
      s.totals.creditKes > 0
        ? notice('info', P.credit, P.customerCredit(formatKes(s.totals.creditKes)))
        : null,
    ),
    settleBox,
    payBlock,
    h(
      'section',
      { class: 'stack-s', 'aria-labelledby': 'sched-h' },
      h('div', { class: 'section-title' }, h('h2', { id: 'sched-h' }, P.schedule)),
      scheduleTable(d),
    ),
    whatIf(id),
    actions.length || ownerActions.length
      ? h(
          'section',
          { class: 'stack-s no-print', 'aria-labelledby': 'act-h' },
          h('div', { class: 'section-title' }, h('h2', { id: 'act-h' }, P.actions)),
          h('div', { class: 'cluster' }, ...actions, ...ownerActions),
        )
      : null,
    h(
      'section',
      { class: 'stack-s', 'aria-labelledby': 'fees-h' },
      h('div', { class: 'section-title' }, h('h2', { id: 'fees-h' }, P.fees)),
      feesTable(d, allowed('fee.waive')),
    ),
    h(
      'section',
      { class: 'stack-s', 'aria-labelledby': 'pay-hist' },
      h('div', { class: 'section-title' }, h('h2', { id: 'pay-hist' }, P.payments)),
      paymentsTable(d),
    ),
    d.requests.length
      ? h(
          'section',
          { class: 'stack-s', 'aria-labelledby': 'req-h' },
          h('div', { class: 'section-title' }, h('h2', { id: 'req-h' }, P.requestsTitle)),
          requestsTable(d),
        )
      : null,
    h(
      'section',
      { class: 'stack-s', 'aria-labelledby': 'agr-h' },
      h('div', { class: 'section-title' }, h('h2', { id: 'agr-h' }, P.agreement)),
      h('p', { class: 'muted' }, P.agreementLead),
      h('details', { class: 'fold' }, h('summary', null, P.terms), kv(termRows)),
      h(
        'details',
        { class: 'fold' },
        h('summary', null, P.agreement),
        h('pre', { class: 'draft' }, d.agreementText),
      ),
      h(
        'details',
        { class: 'fold' },
        h('summary', null, P.versions),
        h('p', { class: 'muted' }, P.versionsLead),
        h(
          'ol',
          { class: 'versions' },
          ...d.versions.map((v) =>
            h(
              'li',
              null,
              h('strong', null, P.versionN(v.version)),
              ` · ${v.kind === 'agreed' ? P.agreed : v.reason} · ${formatDateTime(v.createdAt)}`,
              h(
                'p',
                { class: 'muted' },
                d.items
                  .filter((i) => v.dueDates[i.id] !== undefined)
                  .map((i) => `${itemLabel(i)} ${formatDate(v.dueDates[i.id] as string)}`)
                  .join(' · '),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  return { title, node: root };
}
