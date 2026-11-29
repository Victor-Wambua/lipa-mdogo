import type { PlanSummary } from '../../../server/domain/reports.ts';
import { api } from '../lib/api.ts';
import { dataTable, empty, ladder, pageHead, status } from '../lib/components.ts';
import { h, nextId } from '../lib/dom.ts';
import { formatDate, formatKes } from '../lib/format.ts';
import type { RenderResult } from '../lib/router.ts';
import { allowed, current } from '../lib/session.ts';
import { S } from '../strings.ts';

const P = S.plans;

/** "3 days late", "Completed", "Due 5 Dec 2026": always words, never colour alone. */
export function planStateCell(p: PlanSummary): HTMLElement {
  if (p.status === 'completed') return status('ok', P.state_.completed);
  if (p.status === 'cancelled') return status('info', P.state_.cancelled);
  const parts: HTMLElement[] = [];
  if (p.status === 'defaulted') parts.push(status('bad', P.state_.defaulted));
  else if (p.oldestDaysLate > 0) parts.push(status('bad', P.late(p.oldestDaysLate)));
  else parts.push(status('ok', P.state_.active));
  if (p.rescheduled) parts.push(h('span', { class: 'muted' }, ` ${P.rescheduled}`));
  return h('span', null, ...parts);
}

export function planTable(rows: PlanSummary[], caption: string = P.table): HTMLElement {
  return dataTable({
    caption,
    hideCaption: true,
    rows,
    wide: true,
    empty: empty(P.none, P.noneHint),
    columns: [
      {
        label: P.plan,
        rowHeader: true,
        cell: (p) => h('a', { href: `#/plan/${p.id}` }, `${p.code} · ${p.customerName}`),
      },
      { label: P.item, cell: (p) => p.productName },
      {
        label: P.owed,
        num: true,
        cell: (p) =>
          p.totals.outstandingKes > 0 ? formatKes(p.totals.outstandingKes) : P.nothingOwed,
      },
      {
        label: P.next,
        cell: (p) =>
          p.nextDue
            ? `${formatKes(p.nextDue.outstandingKes)} ${P.dueOn(formatDate(p.nextDue.dueDate))}`
            : '–',
      },
      { label: P.state, cell: (p) => planStateCell(p) },
      { label: P.ladder, cell: (p) => ladder(p.ladder) },
    ],
  });
}

export async function plansPage(query: URLSearchParams): Promise<RenderResult> {
  const statusFilter = query.get('status') ?? '';
  const q = query.get('q') ?? '';
  const params = new URLSearchParams();
  if (statusFilter) params.set('status', statusFilter);
  if (q) params.set('q', q);
  const rows = await api.get<PlanSummary[]>(`/api/plans${params.size ? `?${params}` : ''}`);
  const idQ = nextId('q');
  const idS = nextId('s');
  const go = (next: { status?: string; q?: string }) => {
    const p = new URLSearchParams();
    const st = next.status ?? statusFilter;
    const qq = next.q ?? q;
    if (st) p.set('status', st);
    if (qq) p.set('q', qq);
    location.hash = `/plans${p.size ? `?${p}` : ''}`;
  };
  const search = h('input', {
    id: idQ,
    type: 'search',
    value: q,
    autocomplete: 'off',
    enterkeyhint: 'search',
    spellcheck: 'false',
  });
  const filters = h(
    'form',
    {
      class: 'cluster filters no-print',
      role: 'search',
      onsubmit: (e: Event) => {
        e.preventDefault();
        go({ q: search.value.trim() });
      },
    },
    h('div', { class: 'field' }, h('label', { for: idQ }, P.search), search),
    h(
      'div',
      { class: 'field' },
      h('label', { for: idS }, P.filter),
      h(
        'select',
        { id: idS, onchange: (e: Event) => go({ status: (e.target as HTMLSelectElement).value }) },
        ...Object.entries(P.statuses).map(([v, label]) =>
          h('option', { value: v, selected: v === statusFilter }, label),
        ),
      ),
    ),
    h('button', { class: 'btn', type: 'submit' }, S.common.search),
  );
  const canCreate = allowed('plan.create');
  return {
    title: P.title,
    node: h(
      'div',
      { class: 'stack' },
      pageHead(
        P.title,
        P.lead,
        canCreate ? h('a', { class: 'btn btn--primary', href: '#/new' }, S.nav.newPlan) : null,
      ),
      filters,
      planTable(rows),
    ),
  };
}

/** The attendant's start screen: begin a plan, or follow up the plans that are late or due. */
export async function counterPage(): Promise<RenderResult> {
  const rows = (await api.get<PlanSummary[]>('/api/plans?status=active')).filter(
    (p) => p.oldestDaysLate > 0 || p.nextDue?.dueDate === current()?.today,
  );
  return {
    title: S.counter.title,
    node: h(
      'div',
      { class: 'stack-l' },
      pageHead(
        S.counter.title,
        S.counter.lead,
        h('a', { class: 'btn btn--primary', href: '#/new' }, S.counter.start),
      ),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'fu-h' },
        h(
          'div',
          { class: 'section-title' },
          h('h2', { id: 'fu-h' }, S.counter.follow),
          h('a', { href: '#/plans' }, S.today.seeAll),
        ),
        rows.length ? planTable(rows, S.counter.follow) : empty(S.counter.nothing),
      ),
    ),
  };
}

/** A customer's own plans: what is due and when, in short, with the way to pay. */
export async function customerHome(): Promise<RenderResult> {
  const rows = await api.get<PlanSummary[]>('/api/me/plans');
  return {
    title: S.nav.myPlans,
    node: h(
      'div',
      { class: 'stack-l' },
      pageHead(S.nav.myPlans, 'What you owe, when it is due, and how to pay.'),
      rows.length
        ? h(
            'ul',
            { class: 'plan-cards' },
            ...rows.map((p) =>
              h(
                'li',
                { class: 'panel stack-s' },
                h('h2', null, h('a', { href: `#/plan/${p.id}` }, `${p.productName} (${p.code})`)),
                h(
                  'p',
                  null,
                  p.totals.outstandingKes > 0
                    ? h(
                        'span',
                        null,
                        'Still owed: ',
                        h('strong', null, formatKes(p.totals.outstandingKes)),
                      )
                    : 'Nothing owed.',
                ),
                p.nextDue && p.status === 'active'
                  ? h(
                      'p',
                      null,
                      `${P.next}: ${formatKes(p.nextDue.outstandingKes)} ${P.dueOn(formatDate(p.nextDue.dueDate))}`,
                    )
                  : null,
                h('div', { class: 'cluster' }, planStateCell(p)),
                ladder(p.ladder),
                h(
                  'div',
                  { class: 'cluster' },
                  h('a', { class: 'btn btn--primary', href: `#/plan/${p.id}` }, 'Open'),
                  p.status === 'active' && p.totals.outstandingKes > 0
                    ? h('a', { class: 'btn', href: `#/plan/${p.id}?pay=1` }, S.plan.payFor)
                    : null,
                ),
              ),
            ),
          )
        : empty('You have no plans yet.', 'When the shop sets up a plan for you, it appears here.'),
    ),
  };
}
