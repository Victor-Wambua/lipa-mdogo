import type { Overview, PlanSummary } from '../../../server/domain/reports.ts';
import { formatDateLong } from '../../../shared/time.ts';
import { api } from '../lib/api.ts';
import {
  dataTable,
  empty,
  ladder,
  notice,
  pageHead,
  riskBars,
  sectionTitle,
} from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatKes, plural } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { S } from '../strings.ts';
import { planStateCell } from './plans.ts';

const T = S.today;

function glance(rows: [string, string, string?][]): HTMLElement {
  return h(
    'dl',
    { class: 'glance' },
    ...rows.map(([label, value, note]) =>
      h(
        'div',
        null,
        h('dt', null, label),
        h('dd', null, value, note ? h('small', null, note) : null),
      ),
    ),
  );
}

/** The owner's and the viewer's dashboard: money collected, what is due, how late, and how risky the book is. */
export async function todayPage(): Promise<RenderResult> {
  const o = await api.get<Overview>('/api/overview');
  const total = o.risk.totalOutstandingKes;
  const stateRows: [string, number][] = [
    [T.active, o.states.active],
    [T.rescheduled, o.states.rescheduled],
    [T.completed, o.states.completed],
    [T.defaultedState, o.states.defaulted],
    [T.cancelled, o.states.cancelled],
  ];
  const root = h(
    'div',
    { class: 'stack-l' },
    pageHead(T.title, T.lead(formatDateLong(o.today))),

    h(
      'section',
      { 'aria-labelledby': 'h-collected', class: 'stack-s' },
      sectionTitle(T.collected),
      glance([
        [T.collectedToday, formatKes(o.collected.todayKes)],
        [T.collectedWeek, formatKes(o.collected.weekKes)],
        [T.collectedMonth, formatKes(o.collected.monthKes)],
      ]),
    ),

    h(
      'section',
      { class: 'stack-s', 'aria-label': 'Due and overdue' },
      sectionTitle('Due and overdue'),
      glance([
        [T.dueWeek, formatKes(o.dueThisWeek.kes), plural(o.dueThisWeek.items, 'payment')],
        [T.overdue, formatKes(o.overdue.kes), T.overdueNote(o.overdue.plans)],
        [
          T.rate,
          `${o.collectionRatePercent}%`,
          T.rateNote(formatKes(o.paidOfExpectedKes), formatKes(o.expectedToDateKes)),
        ],
      ]),
    ),

    h(
      'section',
      { class: 'stack-s', 'aria-labelledby': 'h-risk' },
      h('div', { class: 'section-title' }, h('h2', { id: 'h-risk' }, T.risk)),
      h('p', null, T.riskLead(formatKes(o.risk.atRiskKes), o.risk.atRiskPercent)),
      total > 0 ? riskBars(o.risk.buckets, total) : empty(T.nothingLate),
      h('p', { class: 'hint' }, T.riskNote),
      o.defaultedKes > 0
        ? h('p', null, `${T.defaulted}: `, h('strong', null, formatKes(o.defaultedKes)))
        : null,
    ),

    h(
      'div',
      { class: 'split' },
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'h-worst' },
        h(
          'div',
          { class: 'section-title' },
          h('h2', { id: 'h-worst' }, T.worst),
          h('a', { href: '#/plans' }, T.seeAll),
        ),
        o.worst.length ? worstTable(o.worst) : empty(T.nothingLate),
      ),
      h(
        'div',
        { class: 'stack' },
        h(
          'section',
          { class: 'stack-s', 'aria-labelledby': 'h-states' },
          h('div', { class: 'section-title' }, h('h2', { id: 'h-states' }, T.states)),
          h(
            'dl',
            { class: 'kv' },
            ...stateRows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, String(v))]),
          ),
        ),
        h(
          'section',
          { class: 'stack-s', 'aria-labelledby': 'h-need' },
          h('div', { class: 'section-title' }, h('h2', { id: 'h-need' }, T.needsYou)),
          o.exceptionsOpen + o.pendingRequests > 0
            ? h(
                'ul',
                { class: 'attention' },
                h(
                  'li',
                  null,
                  h('span', null, `${plural(o.pendingRequests, 'request')} waiting for the owner`),
                  h('a', { href: '#/inbox' }, S.nav.inbox),
                ),
                h(
                  'li',
                  null,
                  h('span', null, `${plural(o.exceptionsOpen, 'payment or credit')} for a person`),
                  h('a', { href: '#/inbox' }, S.nav.inbox),
                ),
              )
            : notice('ok', null, 'Nothing needs a person right now.'),
        ),
      ),
    ),
  );
  return { title: T.title, node: root };
}

function worstTable(rows: PlanSummary[]): HTMLElement {
  return dataTable({
    caption: S.today.worst,
    hideCaption: true,
    rows,
    columns: [
      {
        label: S.plans.plan,
        rowHeader: true,
        cell: (p) => h('a', { href: `#/plan/${p.id}` }, `${p.code} ${p.customerName}`),
      },
      { label: S.plans.owed, num: true, cell: (p) => formatKes(p.totals.outstandingKes) },
      { label: S.plans.state, cell: (p) => planStateCell(p) },
      { label: S.plans.ladder, cell: (p) => ladder(p.ladder) },
    ],
  });
}
