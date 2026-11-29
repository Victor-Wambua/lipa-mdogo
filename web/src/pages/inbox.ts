import type { ChangeRequestRow } from '../../../server/domain/changes.ts';
import type { ExceptionView } from '../../../server/domain/reports.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import {
  buildForm,
  button,
  dataTable,
  empty,
  notice,
  openDialog,
  pageHead,
  status,
} from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatDate, formatDateTime, formatKes } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { allowed } from '../lib/session.ts';
import { S } from '../strings.ts';

const I = S.inbox;

function decideDialog(r: ChangeRequestRow, planCode: string, approve: boolean): void {
  openDialog(`${approve ? I.approve : I.reject}: ${planCode}`, (close) => {
    const form = buildForm({
      name: I.approve,
      submitLabel: approve ? I.approve : I.reject,
      fields: [{ name: 'note', label: I.decideNote, kind: 'textarea', maxlength: 300 }],
      onSubmit: async (v, key) => {
        const res = await api.post<{
          status: string;
          payKes?: number;
          validOn?: string;
          version?: number;
        }>(`/api/requests/${r.id}/decide`, { approve, note: v.note }, key);
        close();
        toast(
          !approve
            ? I.rejected
            : res.payKes !== undefined
              ? I.settleApprovedLine(formatKes(res.payKes), formatDate(res.validOn as string))
              : res.version
                ? I.rescheduleApprovedLine(res.version)
                : I.approved,
        );
        refresh();
      },
      cancel: { label: S.common.cancel, onclick: close },
    });
    return [form.el];
  });
}

function resolveDialog(e: ExceptionView, action: 'apply' | 'dismiss' | 'refund'): void {
  const label = action === 'apply' ? I.apply : action === 'refund' ? I.refund : I.dismiss;
  openDialog(`${label}: ${e.planCode ?? ''}`, (close) => {
    const form = buildForm({
      name: label,
      submitLabel: label,
      fields: [
        {
          name: 'note',
          label: I.note,
          kind: 'textarea',
          required: true,
          hint: I.noteHint,
          maxlength: 300,
          validate: (v) => (v.length < 3 ? 'Write at least 3 characters.' : null),
        },
      ],
      onSubmit: async (v, key) => {
        await api.post(`/api/exceptions/${e.id}/resolve`, { action, note: v.note }, key);
        close();
        toast(I.done);
        refresh();
      },
      cancel: { label: S.common.cancel, onclick: close },
    });
    return [
      h('p', null, `${formatKes(e.amountKes)}. ${e.why}`),
      action === 'apply' ? h('p', { class: 'muted' }, I.applyHint) : null,
      form.el,
    ];
  });
}

export async function inboxPage(): Promise<RenderResult> {
  const [requests, exceptions, plans] = await Promise.all([
    api.get<ChangeRequestRow[]>('/api/requests'),
    api.get<ExceptionView[]>('/api/exceptions'),
    api.get<{ id: number; code: string; customerName: string }[]>('/api/plans'),
  ]);
  const code = (planId: number) => plans.find((p) => p.id === planId);
  const canDecide = allowed('request.decide');
  const canResolve = allowed('exception.resolve');
  const pending = requests.filter((r) => r.status === 'pending');
  const open = exceptions.filter((e) => e.status === 'open');
  const closed = exceptions.filter((e) => e.status !== 'open');

  const reqTable = pending.length
    ? dataTable({
        caption: I.requestCaption,
        hideCaption: true,
        rows: pending,
        wide: true,
        columns: [
          {
            label: S.plans.plan,
            rowHeader: true,
            cell: (r) =>
              h(
                'a',
                { href: `#/plan/${r.plan_id}` },
                `${code(r.plan_id)?.code ?? ''} · ${code(r.plan_id)?.customerName ?? ''}`,
              ),
          },
          { label: S.plan.requestsTitle, cell: (r) => S.plan.reqKind[r.kind] },
          {
            label: 'Detail',
            cell: (r) =>
              r.kind === 'reschedule'
                ? `To ${formatDate(r.requested_date as string)}${r.note ? `: ${r.note}` : ''}`
                : r.note || 'Exact amount to finish today',
          },
          { label: I.colWhen, cell: (r) => formatDateTime(r.created_at) },
          {
            label: I.colAction,
            cell: (r) =>
              canDecide
                ? h(
                    'div',
                    { class: 'cluster' },
                    button(I.approve, {
                      small: true,
                      kind: 'primary',
                      ariaLabel: `${I.approve}: ${code(r.plan_id)?.code}`,
                      onclick: () => decideDialog(r, code(r.plan_id)?.code ?? '', true),
                    }),
                    button(I.reject, {
                      small: true,
                      ariaLabel: `${I.reject}: ${code(r.plan_id)?.code}`,
                      onclick: () => decideDialog(r, code(r.plan_id)?.code ?? '', false),
                    }),
                  )
                : status('warn', S.plan.pending),
          },
        ],
      })
    : empty(I.requestsNone);

  const exTable = open.length
    ? dataTable({
        caption: I.exceptions,
        hideCaption: true,
        rows: open,
        wide: true,
        columns: [
          {
            label: I.colWhat,
            rowHeader: true,
            cell: (e) =>
              h(
                'span',
                null,
                h('strong', null, e.kind === 'credit_held' ? I.kindCredit : I.kindGateway),
                h('small', { class: 'muted block' }, e.why),
              ),
          },
          { label: I.colAmount, num: true, cell: (e) => formatKes(e.amountKes) },
          {
            label: I.colPlan,
            cell: (e) =>
              e.planId ? h('a', { href: `#/plan/${e.planId}` }, e.planCode ?? '') : '–',
          },
          { label: I.colWhen, cell: (e) => formatDateTime(e.raisedAt) },
          {
            label: I.colAction,
            cell: (e) =>
              canResolve
                ? h(
                    'div',
                    { class: 'stack-s' },
                    h('ol', { class: 'steps' }, ...e.steps.map((s) => h('li', null, s))),
                    h(
                      'div',
                      { class: 'cluster' },
                      e.kind === 'gateway_review'
                        ? button(I.apply, {
                            small: true,
                            kind: 'primary',
                            onclick: () => resolveDialog(e, 'apply'),
                          })
                        : button(I.refund, {
                            small: true,
                            kind: 'primary',
                            onclick: () => resolveDialog(e, 'refund'),
                          }),
                      button(I.dismiss, {
                        small: true,
                        onclick: () => resolveDialog(e, 'dismiss'),
                      }),
                    ),
                  )
                : h('ol', { class: 'steps' }, ...e.steps.map((s) => h('li', null, s))),
          },
        ],
      })
    : empty(I.exceptionsNone);

  return {
    title: I.title,
    node: h(
      'div',
      { class: 'stack-l' },
      pageHead(I.title, I.lead),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'req-h' },
        h('div', { class: 'section-title' }, h('h2', { id: 'req-h' }, I.requests)),
        reqTable,
      ),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'ex-h' },
        h('div', { class: 'section-title' }, h('h2', { id: 'ex-h' }, I.exceptions)),
        h('p', { class: 'muted' }, I.exceptionsLead),
        exTable,
      ),
      closed.length
        ? h(
            'section',
            { class: 'stack-s', 'aria-labelledby': 'hist-h' },
            h('div', { class: 'section-title' }, h('h2', { id: 'hist-h' }, I.resolvedHistory)),
            dataTable({
              caption: I.resolvedHistory,
              hideCaption: true,
              rows: closed,
              columns: [
                {
                  label: I.colWhat,
                  rowHeader: true,
                  cell: (e) => (e.kind === 'credit_held' ? I.kindCredit : I.kindGateway),
                },
                { label: I.colAmount, num: true, cell: (e) => formatKes(e.amountKes) },
                { label: I.colPlan, cell: (e) => e.planCode ?? '–' },
                {
                  label: I.note,
                  cell: (e) =>
                    `${e.status === 'dismissed' ? 'Dismissed' : 'Done'}: ${e.resolution}`,
                },
              ],
            }),
          )
        : null,
      notice(
        'info',
        null,
        'Late fees, waivers, defaults and approvals are all in the audit log under More, Records.',
      ),
    ),
  };
}
