import type { TemplateInput } from '../../../server/domain/setup.ts';
import { api } from '../lib/api.ts';
import { toast } from '../lib/announce.ts';
import { buildForm, button, dataTable, openDialog, pageHead } from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import { formatKes } from '../lib/format.ts';
import { refresh, type RenderResult } from '../lib/router.ts';
import { S } from '../strings.ts';

const T = S.setup;

interface Shop {
  name: string;
  place: string;
  excessMode: 'reduce_final' | 'credit';
  waiveFeeOnSettle: boolean;
}
interface Product {
  id: number;
  name: string;
  cashPriceKes: number;
  active: boolean;
}
type Template = TemplateInput & { id: number };

function productDialog(p: Product | null): void {
  openDialog(p ? T.editing(p.name) : T.productAdd, (close) => [
    buildForm({
      name: T.products,
      submitLabel: T.productSave,
      fields: [
        { name: 'name', label: T.productName, required: true, maxlength: 80, value: p?.name ?? '' },
        {
          name: 'price',
          label: T.productPrice,
          kind: 'kes',
          required: true,
          min: 1,
          hint: T.productPriceHint,
          value: p?.cashPriceKes ?? '',
        },
        { name: 'active', label: T.productActive, kind: 'checkbox', value: p?.active ?? true },
      ],
      onSubmit: async (v, key) => {
        const body = {
          name: v.name,
          cashPriceKes: Number((v.price as string).replace(/\D/g, '')),
          active: v.active === 'true',
        };
        if (p) await api.put(`/api/products/${p.id}`, body);
        else await api.post('/api/products', body, key);
        close();
        toast(T.saved);
        refresh();
      },
      cancel: { label: S.common.cancel, onclick: close },
    }).el,
  ]);
}

function templateDialog(t: Template | null): void {
  const num = (v: string | undefined) => Number((v ?? '0').replace(/\D/g, ''));
  openDialog(t ? T.editing(t.name) : T.templateAdd, (close) => [
    buildForm({
      name: T.templates,
      submitLabel: T.templateSave,
      fields: [
        {
          name: 'name',
          label: T.templateName,
          required: true,
          maxlength: 60,
          value: t?.name ?? '',
        },
        {
          name: 'deposit',
          label: T.deposit,
          kind: 'int',
          required: true,
          min: 5,
          max: 80,
          value: t?.depositPercent ?? 20,
        },
        {
          name: 'count',
          label: T.count,
          kind: 'int',
          required: true,
          min: 2,
          max: 26,
          value: t?.instalments ?? 6,
        },
        {
          name: 'freq',
          label: T.freq,
          kind: 'select',
          required: true,
          value: t?.frequency ?? 'weekly',
          options: [
            { value: 'weekly', label: T.weekly },
            { value: 'monthly', label: T.monthly },
          ],
        },
        {
          name: 'grace',
          label: T.grace,
          kind: 'int',
          required: true,
          min: 0,
          max: 14,
          hint: T.graceHint,
          value: t?.graceDays ?? 2,
        },
        {
          name: 'fee',
          label: T.planFee,
          kind: 'kes',
          required: true,
          min: 0,
          hint: T.planFeeHint,
          value: t?.planFeeKes ?? 0,
        },
        {
          name: 'late',
          label: T.lateFlat,
          kind: 'kes',
          required: true,
          min: 0,
          hint: T.lateFlatHint,
          value: t?.lateFeeFlatKes ?? 0,
        },
        {
          name: 'capEach',
          label: T.lateCapEach,
          kind: 'kes',
          required: true,
          min: 0,
          value: t?.lateFeeCapInstalmentKes ?? 0,
        },
        {
          name: 'capTotal',
          label: T.lateCapTotal,
          kind: 'kes',
          required: true,
          min: 0,
          hint: T.lateCapHint,
          value: t?.lateFeeCapTotalKes ?? 0,
        },
        {
          name: 'release',
          label: T.release,
          kind: 'select',
          required: true,
          value: t?.releaseRule ?? 'half',
          options: [
            { value: 'deposit', label: T.rel.deposit },
            { value: 'half', label: T.rel.half },
            { value: 'completion', label: T.rel.completion },
          ],
        },
        { name: 'active', label: T.templateActive, kind: 'checkbox', value: t?.active ?? true },
      ],
      onSubmit: async (v, key) => {
        const body = {
          name: v.name,
          depositPercent: num(v.deposit),
          instalments: num(v.count),
          frequency: v.freq,
          graceDays: num(v.grace),
          planFeeKes: num(v.fee),
          lateFeeFlatKes: num(v.late),
          lateFeeCapInstalmentKes: num(v.capEach),
          lateFeeCapTotalKes: num(v.capTotal),
          releaseRule: v.release,
          active: v.active === 'true',
        };
        if (t) await api.put(`/api/templates/${t.id}`, body);
        else await api.post('/api/templates', body, key);
        close();
        toast(T.saved);
        refresh();
      },
      cancel: { label: S.common.cancel, onclick: close },
    }).el,
  ]);
}

export async function setupPage(): Promise<RenderResult> {
  const [shop, products, templates, customers] = await Promise.all([
    api.get<Shop>('/api/shop'),
    api.get<Product[]>('/api/products'),
    api.get<Template[]>('/api/templates'),
    api.get<{ id: number; name: string; phoneMasked: string }[]>('/api/customers'),
  ]);
  const shopForm = buildForm({
    name: T.shop,
    submitLabel: T.shopSave,
    fields: [
      { name: 'name', label: T.shopName, required: true, maxlength: 80, value: shop.name },
      { name: 'place', label: T.shopPlace, maxlength: 80, value: shop.place },
      {
        name: 'excess',
        label: T.excess,
        kind: 'select',
        required: true,
        value: shop.excessMode,
        options: [
          { value: 'reduce_final', label: T.excessReduce },
          { value: 'credit', label: T.excessCredit },
        ],
      },
      { name: 'waive', label: T.waive, kind: 'checkbox', value: shop.waiveFeeOnSettle },
    ],
    onSubmit: async (v) => {
      await api.put('/api/shop', {
        name: v.name,
        place: v.place,
        excessMode: v.excess,
        waiveFeeOnSettle: v.waive === 'true',
      });
      toast(T.shopSaved);
      refresh();
    },
  });
  return {
    title: T.title,
    node: h(
      'div',
      { class: 'stack-l' },
      pageHead(T.title, T.lead),
      h(
        'section',
        { class: 'stack', 'aria-labelledby': 'shop-h' },
        h('div', { class: 'section-title' }, h('h2', { id: 'shop-h' }, T.shop)),
        shopForm.el,
      ),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'prod-h' },
        h(
          'div',
          { class: 'section-title' },
          h('h2', { id: 'prod-h' }, T.products),
          button(T.productAdd, { small: true, onclick: () => productDialog(null) }),
        ),
        dataTable({
          caption: T.productsCaption,
          hideCaption: true,
          rows: products,
          columns: [
            { label: T.colName, rowHeader: true, cell: (p) => p.name },
            { label: T.colPrice, num: true, cell: (p) => formatKes(p.cashPriceKes) },
            { label: T.colOffered, cell: (p) => (p.active ? S.common.yes : S.common.no) },
            {
              label: 'Action',
              cell: (p) =>
                button(T.edit, {
                  small: true,
                  ariaLabel: `${T.edit}: ${p.name}`,
                  onclick: () => productDialog(p),
                }),
            },
          ],
        }),
      ),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'tpl-h' },
        h(
          'div',
          { class: 'section-title' },
          h('h2', { id: 'tpl-h' }, T.templates),
          button(T.templateAdd, { small: true, onclick: () => templateDialog(null) }),
        ),
        dataTable({
          caption: T.templatesCaption,
          hideCaption: true,
          wide: true,
          rows: templates,
          columns: [
            { label: T.colName, rowHeader: true, cell: (t) => t.name },
            {
              label: T.colTerms,
              cell: (t) =>
                `${t.depositPercent}% down, ${t.instalments} ${t.frequency === 'weekly' ? 'weekly' : 'monthly'}, grace ${t.graceDays} days, plan fee ${formatKes(t.planFeeKes)}, late fee ${t.lateFeeFlatKes > 0 ? `${formatKes(t.lateFeeFlatKes)} (caps ${formatKes(t.lateFeeCapInstalmentKes)} each, ${formatKes(t.lateFeeCapTotalKes)} total)` : 'none'}`,
            },
            { label: T.colOffered, cell: (t) => (t.active ? S.common.yes : S.common.no) },
            {
              label: 'Action',
              cell: (t) =>
                button(T.edit, {
                  small: true,
                  ariaLabel: `${T.edit}: ${t.name}`,
                  onclick: () => templateDialog(t),
                }),
            },
          ],
        }),
      ),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'cust-h' },
        h(
          'div',
          { class: 'section-title' },
          h('h2', { id: 'cust-h' }, T.customers),
          h('a', { href: '#/new' }, S.nav.newPlan),
        ),
        dataTable({
          caption: T.customersCaption,
          hideCaption: true,
          rows: customers,
          columns: [
            { label: T.colName, rowHeader: true, cell: (c) => c.name },
            { label: T.colPhone, cell: (c) => h('span', { class: 'mono' }, c.phoneMasked) },
          ],
        }),
      ),
    ),
  };
}
