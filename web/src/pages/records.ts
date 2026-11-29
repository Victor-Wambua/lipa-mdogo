import type { BooksReport } from '../../../server/domain/books.ts';
import type { TrialBalanceRow } from '../../../server/domain/journal.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import { button, dataTable, notice, pageHead } from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatDate, formatDateTime, formatKes } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { allowed } from '../lib/session.ts';
import { S } from '../strings.ts';

const R = S.records;

interface AuditRow {
  id: number;
  at: number;
  actor: string;
  role: string;
  action: string;
  entity: string;
  entityId: string;
  detail: Record<string, unknown>;
}
interface DayRow {
  date: string;
  ranAt: number;
  feesCount: number;
  feesTotalKes: number;
  creditAppliedKes: number;
  remindersCount: number;
}

const detailText = (d: Record<string, unknown>): string =>
  Object.entries(d)
    .map(([k, v]) => `${k}: ${typeof v === 'number' && /kes/i.test(k) ? formatKes(v) : String(v)}`)
    .join(', ');

export async function recordsPage(): Promise<RenderResult> {
  const [books, audit, days] = await Promise.all([
    api.get<{ report: BooksReport; trialBalance: TrialBalanceRow[] }>('/api/books'),
    api.get<AuditRow[]>('/api/audit'),
    api.get<DayRow[]>('/api/days'),
  ]);
  const canRun = allowed('day.run');
  return {
    title: R.title,
    node: h(
      'div',
      { class: 'stack-l' },
      pageHead(R.title, R.lead),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'b-h' },
        h('div', { class: 'section-title' }, h('h2', { id: 'b-h' }, R.books)),
        books.report.ok
          ? notice('ok', null, R.booksOk(books.report.checks))
          : notice(
              'bad',
              R.booksBad,
              h('ul', null, ...books.report.problems.map((p) => h('li', null, p))),
            ),
        dataTable({
          caption: R.trialCaption,
          hideCaption: true,
          rows: books.trialBalance,
          columns: [
            { label: R.colAccount, rowHeader: true, cell: (r) => `${r.account} ${r.name}` },
            { label: R.colDebit, num: true, cell: (r) => formatKes(r.debit) },
            { label: R.colCredit, num: true, cell: (r) => formatKes(r.credit) },
          ],
        }),
      ),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'd-h' },
        h(
          'div',
          { class: 'section-title' },
          h('h2', { id: 'd-h' }, R.days),
          canRun
            ? button(R.runDay, {
                small: true,
                onclick: async () => {
                  const res = await api.post<{ alreadyRun: boolean }>('/api/day/run', {});
                  toast(res.alreadyRun ? R.runDayAlready : R.runDayDone);
                  refresh();
                },
              })
            : null,
        ),
        h('p', { class: 'muted' }, R.daysLead),
        dataTable({
          caption: R.daysCaption,
          hideCaption: true,
          rows: days.slice(0, 10),
          columns: [
            { label: R.colDay, rowHeader: true, cell: (r) => formatDate(r.date) },
            {
              label: R.colFees,
              num: true,
              cell: (r) => `${r.feesCount} (${formatKes(r.feesTotalKes)})`,
            },
            { label: R.colRem, num: true, cell: (r) => String(r.remindersCount) },
          ],
        }),
      ),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'a-h' },
        h('div', { class: 'section-title' }, h('h2', { id: 'a-h' }, R.audit)),
        dataTable({
          caption: R.auditCaption,
          hideCaption: true,
          wide: true,
          rows: audit.slice(0, 60),
          columns: [
            { label: R.colWhen, rowHeader: true, cell: (r) => formatDateTime(r.at) },
            { label: R.colWho, cell: (r) => `${r.actor} (${r.role})` },
            { label: R.colAction, cell: (r) => h('span', { class: 'mono' }, r.action) },
            {
              label: R.colDetail,
              cell: (r) =>
                `${r.entity} ${r.entityId}${Object.keys(r.detail).length ? `: ${detailText(r.detail)}` : ''}`,
            },
          ],
        }),
      ),
    ),
  };
}
