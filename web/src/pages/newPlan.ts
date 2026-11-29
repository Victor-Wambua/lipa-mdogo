import type { Quote } from '../../../server/domain/plans.ts';
import { RELEASE_LABEL } from '../../../shared/release.ts';
import { api, ApiError } from '../lib/api.ts';
import { announce, toast } from '../lib/announce.ts';
import { buildForm, dataTable, notice, pageHead } from '../lib/components.ts';
import { h, nextId, replace } from '../lib/dom.ts';
import { formatDateLong, formatKes, plural } from '../lib/format.ts';
import { go, type RenderResult } from '../lib/router.ts';
import { S } from '../strings.ts';

const N = S.newPlan;

interface Opt {
  id: number;
  name: string;
}

function select(
  label: string,
  options: { value: string; label: string }[],
  value: string,
  id: string,
): HTMLElement {
  return h(
    'div',
    { class: 'field' },
    h('label', { for: id }, label),
    h(
      'select',
      { id, name: id },
      h('option', { value: '' }, N.choose),
      ...options.map((o) => h('option', { value: o.value, selected: o.value === value }, o.label)),
    ),
  );
}

function bigFigures(q: Quote): HTMLElement {
  const inst = q.schedule.filter((l) => l.kind === 'instalment');
  const first = inst[0];
  const same = inst.slice(0, -1).every((l) => l.amountKes === first?.amountKes);
  return h(
    'dl',
    { class: 'glance' },
    h('div', null, h('dt', null, N.totalLabel), h('dd', null, formatKes(q.totalKes))),
    h('div', null, h('dt', null, N.depositLabel), h('dd', null, formatKes(q.depositKes))),
    h(
      'div',
      null,
      h(
        'dt',
        null,
        `${N.instalmentsLabel} (${plural(inst.length, q.terms.frequency === 'weekly' ? 'week' : 'month')})`,
      ),
      h(
        'dd',
        null,
        first ? formatKes(first.amountKes) : '–',
        !same && inst.length
          ? h(
              'small',
              null,
              `last ${formatKes((inst[inst.length - 1] as { amountKes: number }).amountKes)}`,
            )
          : null,
      ),
    ),
  );
}

function agreementView(q: Quote): HTMLElement {
  return h(
    'section',
    { class: 'stack agreement', 'aria-labelledby': 'agr-h' },
    h('h2', { id: 'agr-h' }, N.step2),
    h('p', { class: 'muted' }, N.readTo),
    bigFigures(q),
    h(
      'dl',
      { class: 'kv' },
      h('dt', null, N.extraLabel),
      h('dd', null, h('strong', null, formatKes(q.totalCostOfCreditKes))),
      h('dt', null, N.lateMaxLabel),
      h('dd', null, formatKes(q.agreement.worstCaseLateFeesKes)),
      h('dt', null, S.plan.release),
      h('dd', null, RELEASE_LABEL[q.release]),
    ),
    h('ol', { class: 'agreement-lines' }, ...q.agreement.lines.map((l) => h('li', null, l))),
    h('h3', null, N.schedule),
    dataTable({
      caption: N.scheduleCaption,
      hideCaption: true,
      rows: q.schedule,
      columns: [
        {
          label: S.plan.colNo,
          rowHeader: true,
          cell: (l) => (l.kind === 'deposit' ? S.plan.deposit : S.plan.instalment(l.seq)),
        },
        { label: S.plan.colDue, cell: (l) => formatDateLong(l.dueDate) },
        { label: S.plan.colAmount, num: true, cell: (l) => formatKes(l.amountKes) },
      ],
      footer: [
        h(
          'tr',
          { class: 'is-total' },
          h('th', { scope: 'row', colspan: 2 }, N.totalLabel),
          h('td', { class: 'num' }, formatKes(q.totalKes)),
        ),
      ],
    }),
  );
}

export async function newPlanPage(query: URLSearchParams): Promise<RenderResult> {
  const [customers, products, templates] = await Promise.all([
    api.get<{ id: number; name: string; phoneMasked: string }[]>('/api/customers'),
    api.get<{ id: number; name: string; cashPriceKes: number; active: boolean }[]>('/api/products'),
    api.get<{ id: number; name: string; active: boolean }[]>('/api/templates'),
  ]);
  const ids = { c: nextId('cust'), p: nextId('prod'), t: nextId('tpl') };
  const pickC = select(
    N.customer,
    customers.map((c: Opt & { phoneMasked: string }) => ({
      value: String(c.id),
      label: `${c.name} · ${c.phoneMasked}`,
    })),
    query.get('customer') ?? '',
    ids.c,
  );
  const pickP = select(
    N.product,
    products
      .filter((p) => p.active)
      .map((p) => ({ value: String(p.id), label: `${p.name} · ${formatKes(p.cashPriceKes)}` })),
    query.get('product') ?? '',
    ids.p,
  );
  const pickT = select(
    N.template,
    templates.filter((t) => t.active).map((t) => ({ value: String(t.id), label: t.name })),
    query.get('template') ?? '',
    ids.t,
  );
  const read = () => ({
    customerId: Number((document.getElementById(ids.c) as HTMLSelectElement).value),
    productId: Number((document.getElementById(ids.p) as HTMLSelectElement).value),
    templateId: Number((document.getElementById(ids.t) as HTMLSelectElement).value),
  });
  const stage = h('div', { class: 'stack-l', 'aria-live': 'polite' });
  const pickErr = h('div', { 'aria-live': 'assertive' });

  async function showQuote(announceIt = true): Promise<void> {
    const choice = read();
    if (!choice.customerId || !choice.productId || !choice.templateId) {
      replace(pickErr, notice('bad', null, 'Choose a customer, an item and a plan.'));
      return;
    }
    replace(pickErr);
    let q: Quote;
    try {
      q = await api.post<Quote>('/api/plans/quote', choice);
    } catch (e) {
      replace(
        pickErr,
        notice('bad', S.errors.notSaved, e instanceof Error ? e.message : String(e)),
      );
      return;
    }
    const confirm = buildForm({
      name: N.confirmTitle,
      submitLabel: N.create,
      fields: [
        {
          name: 'phone',
          label: N.confirmPhone,
          kind: 'tel',
          required: true,
          hint: N.confirmHint,
          autocomplete: 'off',
          enterkeyhint: 'next',
          maxlength: 20,
        },
        { name: 'agree', label: N.agree, kind: 'checkbox', required: true },
      ],
      onSubmit: async (v, key) => {
        try {
          const r = await api.post<{ planId: number; code: string }>(
            '/api/plans',
            { ...choice, summaryHash: q.summaryHash, confirmPhone: v.phone },
            key,
          );
          toast(N.created(r.code));
          go(`/plan/${r.planId}?pay=1`);
        } catch (e) {
          if (e instanceof ApiError && e.code === 'terms_changed') {
            await showQuote(false);
            replace(pickErr, notice('warn', null, N.termsChanged));
            return;
          }
          throw e;
        }
      },
    });
    replace(
      stage,
      agreementView(q),
      h(
        'section',
        { class: 'stack panel', 'aria-labelledby': 'conf-h' },
        h('h2', { id: 'conf-h' }, N.confirmTitle),
        h('p', { class: 'muted' }, N.confirmLead),
        confirm.el,
      ),
    );
    if (announceIt) announce('The agreement is shown below.');
    (document.getElementById('agr-h') as HTMLElement | null)?.scrollIntoView({ block: 'start' });
  }

  const addCustomer = h(
    'details',
    { class: 'fold no-print' },
    h('summary', null, N.addCustomer),
    buildForm({
      name: N.addCustomer,
      submitLabel: N.addSave,
      fields: [
        {
          name: 'name',
          label: N.addName,
          kind: 'text',
          required: true,
          autocomplete: 'off',
          maxlength: 60,
          enterkeyhint: 'next',
        },
        {
          name: 'phone',
          label: N.addPhone,
          kind: 'tel',
          required: true,
          hint: N.addPhoneHint,
          autocomplete: 'off',
          maxlength: 20,
          enterkeyhint: 'done',
        },
      ],
      onSubmit: async (v, key) => {
        const r = await api.post<{ id: number }>(
          '/api/customers',
          { name: v.name, phone: v.phone },
          key,
        );
        toast(N.addDone);
        const { productId, templateId } = read();
        go(
          `/new?customer=${r.id}${productId ? `&product=${productId}` : ''}${templateId ? `&template=${templateId}` : ''}`,
        );
      },
    }).el,
  );

  const choose = h(
    'form',
    {
      class: 'form',
      novalidate: true,
      'aria-label': N.step1,
      onsubmit: (e: Event) => {
        e.preventDefault();
        void showQuote();
      },
    },
    pickErr,
    pickC,
    pickP,
    pickT,
    h(
      'div',
      { class: 'cluster' },
      h('button', { class: 'btn btn--primary', type: 'submit' }, N.quote),
    ),
  );

  const node = h(
    'div',
    { class: 'stack-l' },
    pageHead(N.title, N.lead),
    h(
      'section',
      { class: 'stack', 'aria-labelledby': 'choose-h' },
      h('h2', { id: 'choose-h' }, N.step1),
      customers.length ? choose : notice('info', null, N.noCustomers),
      addCustomer,
    ),
    stage,
  );
  if (query.get('customer') && query.get('product') && query.get('template'))
    queueMicrotask(() => void showQuote(false));
  return { title: N.title, node };
}
