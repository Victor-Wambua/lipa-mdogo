import type { PlanDetail } from '../../../server/domain/reports.ts';
import { api } from '../lib/api.ts';
import { button, dataTable, kv, notice } from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatDate, formatDateTime, formatKes } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { S } from '../strings.ts';

const D = S.docs;

interface ReceiptData {
  paymentId: number;
  receiptNo: string;
  isTest: boolean;
  shopName: string;
  shopPlace: string;
  customerName: string;
  phoneMasked: string;
  planCode: string;
  planId: number;
  productName: string;
  amountKes: number;
  issuedAt: number;
  mpesaReceipt: string | null;
  payerMasked: string | null;
  lines: { label: string; amountKes: number }[];
  creditKes: number;
  balanceNowKes: number;
}

/** A paper-like page: a letterhead, the document, a stamp saying it is a demo, and a print button. */
function sheet(
  title: string,
  shop: string,
  place: string,
  ...body: (HTMLElement | null)[]
): HTMLElement {
  return h(
    'article',
    { class: 'sheet stack' },
    h(
      'div',
      { class: 'cluster no-print' },
      button(S.common.print, { kind: 'primary', onclick: () => window.print() }),
      h('a', { class: 'btn', href: 'javascript:history.back()' }, S.common.back),
    ),
    h(
      'header',
      { class: 'sheet-head' },
      h('p', { class: 'sheet-shop' }, shop),
      place ? h('p', { class: 'muted' }, place) : null,
      h('h1', { id: 'page-title', tabindex: '-1' }, title),
    ),
    ...body,
    h('p', { class: 'hint sheet-stamp' }, D.demoStamp),
  );
}

export async function receiptPage(paymentId: number): Promise<RenderResult> {
  const r = await api.get<ReceiptData>(`/api/payments/${paymentId}/receipt`);
  const rows: [string, string][] = [
    [D.plan, `${r.planCode}, ${r.productName}`],
    [D.to, `${r.customerName} (${r.phoneMasked})`],
    [D.amount, formatKes(r.amountKes)],
    [D.when, formatDateTime(r.issuedAt)],
    ...(r.mpesaReceipt ? ([[D.mpesa, r.mpesaReceipt]] as [string, string][]) : []),
    ...(r.payerMasked ? ([[D.from, r.payerMasked]] as [string, string][]) : []),
  ];
  const node = sheet(
    `${D.receipt} ${r.receiptNo}`,
    r.shopName,
    r.shopPlace,
    r.isTest ? notice('warn', 'Sandbox test', D.receiptTest) : null,
    kv(rows),
    r.isTest
      ? null
      : h(
          'section',
          { class: 'stack-s' },
          h('h2', null, D.applied),
          r.lines.length
            ? dataTable({
                caption: D.applied,
                hideCaption: true,
                compact: true,
                rows: r.lines,
                columns: [
                  { label: 'For', rowHeader: true, cell: (l) => l.label },
                  { label: S.plan.colAmount, num: true, cell: (l) => formatKes(l.amountKes) },
                ],
              })
            : null,
          r.creditKes > 0
            ? h('p', null, `${D.credit}: `, h('strong', null, formatKes(r.creditKes)))
            : null,
          h('p', null, `${D.balance}: `, h('strong', null, formatKes(r.balanceNowKes))),
          h(
            'p',
            { class: 'no-print' },
            h('a', { href: `#/plan/${r.planId}` }, `Open ${r.planCode}`),
          ),
        ),
  );
  return { title: `${D.receipt} ${r.receiptNo}`, node };
}

async function planDoc(
  planId: number,
): Promise<{ d: PlanDetail; shop: { name: string; place: string } }> {
  const d = await api.get<PlanDetail>(`/api/plans/${planId}`);
  const shop = await api.get<{ name: string; place: string } | null>('/api/shop').catch(() => null);
  return { d, shop: shop ?? { name: S.app, place: '' } };
}

export async function statementPage(planId: number): Promise<RenderResult> {
  const { d, shop } = await planDoc(planId);
  const s = d.summary;
  const node = sheet(
    `${D.statement}: ${s.code}`,
    shop.name,
    shop.place,
    kv([
      [D.to, `${s.customerName} (${s.phoneMasked})`],
      [D.plan, `${s.code}, ${s.productName}, agreed ${formatDate(s.agreementDate)}`],
      [S.plan.total, formatKes(d.terms.totalOwedKes)],
      [S.plan.paid, formatKes(s.totals.paidKes + s.totals.waivedKes)],
      [S.plan.lateFees, formatKes(s.totals.lateFeesKes)],
      [S.plan.owed, formatKes(s.totals.outstandingKes)],
    ]),
    h('h2', null, S.plan.schedule),
    dataTable({
      caption: S.plan.scheduleCaption,
      hideCaption: true,
      compact: true,
      rows: d.items,
      columns: [
        {
          label: S.plan.colNo,
          rowHeader: true,
          cell: (i) => (i.kind === 'deposit' ? S.plan.deposit : S.plan.instalment(i.seq)),
        },
        { label: S.plan.colDue, cell: (i) => formatDate(i.dueDate) },
        { label: S.plan.colAmount, num: true, cell: (i) => formatKes(i.amountKes) },
        { label: S.plan.colPaid, num: true, cell: (i) => formatKes(i.paidKes + i.waivedKes) },
        { label: S.plan.colLeft, num: true, cell: (i) => formatKes(i.outstandingKes) },
      ],
    }),
    d.fees.length
      ? h(
          'div',
          null,
          h('h2', null, S.plan.fees),
          dataTable({
            caption: S.plan.feesCaption,
            hideCaption: true,
            rows: d.fees,
            columns: [
              { label: S.plan.colNo, rowHeader: true, cell: (f) => S.plan.lateFeeFor(f.itemSeq) },
              { label: S.plan.colAmount, num: true, cell: (f) => formatKes(f.amountKes) },
              { label: S.plan.colLeft, num: true, cell: (f) => formatKes(f.outstandingKes) },
            ],
          }),
        )
      : null,
    h('h2', null, S.plan.payments),
    dataTable({
      caption: S.plan.paymentsCaption,
      hideCaption: true,
      compact: true,
      rows: d.payments.filter((p) => !p.isTest),
      empty: h('p', { class: 'muted' }, S.plan.noPayments),
      columns: [
        { label: S.plan.colDate, rowHeader: true, cell: (p) => formatDateTime(p.receivedAt) },
        { label: S.plan.colReceipt, cell: (p) => p.receiptNo },
        { label: S.plan.colAmount, num: true, cell: (p) => formatKes(p.amountKes) },
      ],
    }),
  );
  return { title: `${D.statement} ${s.code}`, node };
}

export async function agreementPage(planId: number): Promise<RenderResult> {
  const { d, shop } = await planDoc(planId);
  const node = sheet(
    `${D.agreement}: ${d.summary.code}`,
    shop.name,
    shop.place,
    h(
      'ol',
      { class: 'agreement-lines' },
      ...d.agreementText.split('\n').map((l) => h('li', null, l)),
    ),
    h(
      'p',
      { class: 'hint' },
      `Agreed ${formatDate(d.summary.agreementDate)}. Confirmed with the number ${d.summary.phoneMasked}. Fingerprint of this text (SHA-256): `,
      h('span', { class: 'mono' }, d.agreementHash.slice(0, 16)),
      '…',
    ),
    h(
      'p',
      { class: 'sign-line' },
      'Customer signature: ______________________   Shop: ______________________',
    ),
  );
  return { title: `${D.agreement} ${d.summary.code}`, node };
}

export async function certificatePage(planId: number): Promise<RenderResult> {
  const { d, shop } = await planDoc(planId);
  const s = d.summary;
  if (s.status !== 'completed')
    return {
      title: D.certificate,
      node: h(
        'div',
        { class: 'stack' },
        notice('info', null, 'A certificate is available once the plan is paid in full.'),
      ),
    };
  const node = sheet(
    D.certificate,
    shop.name,
    shop.place,
    h('p', { class: 'certificate' }, D.certificateLine(s.customerName, s.productName, s.code)),
    kv([
      [S.plan.total, formatKes(d.terms.totalOwedKes)],
      [S.plan.paid, formatKes(s.totals.paidKes + s.totals.waivedKes)],
      ['Completed', d.statusAt ? formatDateTime(d.statusAt) : '–'],
    ]),
  );
  return { title: D.certificate, node };
}

export async function handbackPage(planId: number): Promise<RenderResult> {
  const n = await api.get<{
    shopName: string;
    shopPlace: string;
    planCode: string;
    customerName: string;
    phoneMasked: string;
    productName: string;
    lines: string[];
  }>(`/api/plans/${planId}/handback`);
  const node = sheet(
    `${D.handback}: ${n.planCode}`,
    n.shopName,
    n.shopPlace,
    kv([
      [D.to, `${n.customerName} (${n.phoneMasked})`],
      [D.plan, `${n.planCode}, ${n.productName}`],
    ]),
    h('ol', { class: 'agreement-lines' }, ...n.lines.map((l) => h('li', null, l))),
  );
  return { title: `${D.handback} ${n.planCode}`, node };
}
