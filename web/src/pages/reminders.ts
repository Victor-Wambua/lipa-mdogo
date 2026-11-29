import { PLACEHOLDERS, renderReminder } from '../../../shared/reminders.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import { buildForm, empty, notice, pageHead, status } from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatDate } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { allowed } from '../lib/session.ts';
import { S } from '../strings.ts';

const R = S.reminders;

interface Reminders {
  draftedOn: string | null;
  drafts: {
    id: number;
    kind: 'due_soon' | 'overdue';
    body: string;
    planCode: string;
    planId: number;
    customerName: string;
  }[];
  templates: { due_soon: string; overdue: string };
}

export async function remindersPage(): Promise<RenderResult> {
  const r = await api.get<Reminders>('/api/reminders');
  const canEdit = allowed('reminder.edit');
  const list = r.drafts.length
    ? h(
        'ul',
        { class: 'drafts' },
        ...r.drafts.map((d) =>
          h(
            'li',
            { class: 'draft-card' },
            h(
              'div',
              { class: 'cluster' },
              status(
                d.kind === 'overdue' ? 'bad' : 'info',
                d.kind === 'overdue' ? R.overdue : R.dueSoon,
              ),
              h('a', { href: `#/plan/${d.planId}` }, `${d.planCode} · ${d.customerName}`),
              h('span', { class: 'muted' }, R.badge),
            ),
            h('pre', { class: 'draft' }, d.body),
          ),
        ),
      )
    : empty(R.none, R.noneHint);

  const sample = {
    name: 'Amina',
    amount: '2,500',
    item: 'Smartphone',
    plan: 'P0001',
    due: '5 Dec 2026',
    days: '3',
  };
  const wording = (kind: 'due_soon' | 'overdue', label: string) =>
    buildForm({
      name: `${R.wording}: ${label}`,
      submitLabel: R.save,
      fields: [
        {
          name: 'text',
          label,
          kind: 'textarea',
          required: true,
          value: r.templates[kind],
          maxlength: 320,
          hint: R.wordingLead,
        },
      ],
      onSubmit: async (v) => {
        await api.put(`/api/reminders/${kind}`, { text: v.text });
        toast(R.saved);
        refresh();
      },
    });
  const preview = (kind: 'due_soon' | 'overdue') =>
    h('p', { class: 'hint' }, 'Preview: ', renderReminder(r.templates[kind], sample));

  return {
    title: R.title,
    node: h(
      'div',
      { class: 'stack-l' },
      pageHead(R.title, R.lead),
      notice(
        'info',
        null,
        `${R.badge}. ${PLACEHOLDERS.length} placeholders are filled in for each customer.`,
      ),
      r.draftedOn ? h('p', { class: 'muted' }, R.draftedOn(formatDate(r.draftedOn))) : null,
      list,
      canEdit
        ? h(
            'section',
            { class: 'stack', 'aria-labelledby': 'w-h' },
            h('div', { class: 'section-title' }, h('h2', { id: 'w-h' }, R.wording)),
            h('div', { class: 'stack' }, wording('due_soon', R.dueSoon).el, preview('due_soon')),
            h('div', { class: 'stack' }, wording('overdue', R.overdue).el, preview('overdue')),
          )
        : null,
    ),
  };
}
