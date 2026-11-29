import type { PayRequestView } from '../../../server/domain/payRequests.ts';
import { SCENARIOS } from '../../../server/gateway/simulator.ts';
import {
  MOCK_GATEWAY_CAP_KES,
  PROVIDER_LABEL,
  SANDBOX_CHARGE_KES,
  type ProviderId,
} from '../../../shared/gateway.ts';
import { parseKes } from '../../../shared/money.ts';
import { api, ApiError, keyFor } from '../lib/api.ts';
import { announce } from '../lib/announce.ts';
import { button, notice } from '../lib/components.ts';
import { append, h, nextId, replace } from '../lib/dom.ts';
import { formatKes } from '../lib/format.ts';
import { refresh } from '../lib/router.ts';
import { S } from '../strings.ts';

const P = S.pay;
/** About 1.5 s at first, then easing off. The last value repeats. */
const BACKOFF_MS = [1_500, 1_500, 2_000, 3_000, 4_000, 5_000];

export interface PayContext {
  planId: number;
  planCode: string;
  /** Everything still owed on the plan. */
  owedKes: number;
  /** What has fallen due: late fees and instalments due on or before today. */
  dueNowKes: number;
  /** An exact settlement amount approved for today, if any. */
  presetKes?: number;
}

/** The pay-by-prompt panel: form, then a progress panel that polls until the gateway has decided. */
export async function payPanel(c: PayContext): Promise<HTMLElement> {
  const [options, existing] = await Promise.all([
    api.get<{ providers: ProviderId[]; allowScenarios: boolean }>('/api/pay/options'),
    api.get<PayRequestView[]>(`/api/pay/requests?planId=${c.planId}`),
  ]);
  const stage = h('div', { class: 'stack', 'aria-live': 'polite' });
  const keys = new Map<string, string>();
  const root = h('section', { class: 'stack pay-panel', 'aria-labelledby': 'pay-h' });
  const initial = c.presetKes ?? (c.dueNowKes > 0 ? c.dueNowKes : c.owedKes);

  // ---- progress ---------------------------------------------------------------------------------
  function showProgress(first: PayRequestView): void {
    let view = first;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const panel = h('div', { class: 'progress', role: 'group', 'aria-label': 'Payment progress' });
    const draw = (): void => {
      const done = view.status === 'succeeded';
      const bad =
        view.status === 'failed' || view.status === 'cancelled' || view.status === 'timed_out';
      const review = view.status === 'needs_review';
      const title = done
        ? P.paid
        : review
          ? P.needsPerson
          : bad
            ? P.failed
            : view.status === 'creating'
              ? P.sending
              : P.confirming;
      replace(
        panel,
        h(
          'h3',
          null,
          !done && !bad && !review ? h('span', { class: 'pulse', 'aria-hidden': 'true' }) : null,
          !done && !bad && !review ? ' ' : '',
          title,
        ),
        h(
          'p',
          null,
          done && view.receiptNo
            ? P.paidLine(formatKes(view.chargedKes), view.receiptNo)
            : view.message,
        ),
        h(
          'p',
          { class: 'hint' },
          `${P.reference}: ${view.id} · ${PROVIDER_LABEL[view.provider]} · ${formatKes(view.chargedKes)}${view.phoneMasked ? ` · ${view.phoneMasked}` : ''}`,
        ),
        done && view.paymentId
          ? h(
              'div',
              { class: 'cluster' },
              h(
                'a',
                { class: 'btn btn--primary', href: `#/receipt/${view.paymentId}` },
                P.viewReceipt,
              ),
              button(P.backToPlan, { onclick: () => refresh() }),
            )
          : null,
        bad
          ? h(
              'div',
              { class: 'cluster' },
              button(P.tryAgain, { kind: 'primary', onclick: () => refresh() }),
            )
          : null,
        review
          ? h('div', { class: 'cluster' }, button(S.common.back, { onclick: () => refresh() }))
          : null,
      );
      announce(title);
    };
    const settled = () =>
      ['succeeded', 'failed', 'cancelled', 'timed_out', 'needs_review', 'creating'].includes(
        view.status,
      );
    const tick = async (): Promise<void> => {
      if (!document.contains(panel)) return;
      if (document.hidden) {
        document.addEventListener('visibilitychange', () => void tick(), { once: true });
        return;
      }
      try {
        view = await api.get<PayRequestView>(`/api/pay/requests/${view.id}`);
        draw();
      } catch (e) {
        const wait = e instanceof ApiError ? (e.retryAfterSeconds ?? 0) : 0;
        if (wait > 0) await new Promise((r) => setTimeout(r, wait * 1000));
      }
      // A timed-out prompt is watched a little longer: a late success moves it to "needs a person", never to paid.
      if (view.status === 'timed_out' && Date.now() > view.expiresAt + 45_000) return;
      if (view.status !== 'timed_out' && settled()) return;
      attempt += 1;
      timer = setTimeout(() => void tick(), BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]);
    };
    replace(stage, panel);
    draw();
    panel.setAttribute('tabindex', '-1');
    panel.focus();
    if (!settled() || view.status === 'timed_out') timer = setTimeout(() => void tick(), 1_200);
    window.addEventListener('hashchange', () => timer && clearTimeout(timer), { once: true });
  }

  // ---- form -------------------------------------------------------------------------------------
  const ids = {
    amount: nextId('amt'),
    phone: nextId('ph'),
    scn: nextId('scn'),
    ack: nextId('ack'),
  };
  const amountInput = h('input', {
    id: ids.amount,
    name: 'amount',
    type: 'text',
    inputmode: 'numeric',
    autocomplete: 'off',
    enterkeyhint: 'next',
    value: String(initial),
    'aria-describedby': `${ids.amount}-hint ${ids.amount}-err`,
  });
  const phoneInput = h('input', {
    id: ids.phone,
    name: 'phone',
    type: 'tel',
    inputmode: 'tel',
    autocomplete: 'off',
    enterkeyhint: 'go',
    'aria-describedby': `${ids.phone}-hint ${ids.phone}-err`,
  });
  const amountErr = h('p', { id: `${ids.amount}-err`, class: 'field-error', hidden: true });
  const phoneErr = h('p', { id: `${ids.phone}-err`, class: 'field-error', hidden: true });
  const ackErr = h('p', { class: 'field-error', hidden: true, id: `${ids.ack}-err` });
  const summary = h('div', { 'aria-live': 'assertive' });
  let provider: ProviderId = 'simulator';
  const ack = h('input', { id: ids.ack, type: 'checkbox', 'aria-describedby': `${ids.ack}-err` });
  const ackBox = h(
    'div',
    { class: 'stack-s', hidden: true },
    notice(
      'warn',
      'Before you use the sandbox',
      'This sends a real prompt to a real phone. Use only your own number.',
    ),
    h('div', { class: 'check' }, ack, h('label', { for: ids.ack }, P.sandboxAck)),
    ackErr,
  );
  const scenario = h(
    'select',
    { id: ids.scn },
    ...SCENARIOS.map((s) => h('option', { value: s }, P.scenarios[s] ?? s)),
  );
  const scenarioBox = h(
    'div',
    { class: 'field', hidden: !options.allowScenarios },
    h('label', { for: ids.scn }, P.outcome),
    h('p', { class: 'hint' }, 'Demo only: choose how the simulated customer answers.'),
    scenario,
  );
  const sandboxNote = h('p', { class: 'hint', hidden: true });

  const setErr = (el: HTMLElement, input: HTMLElement | null, msg: string | null) => {
    el.textContent = msg ?? '';
    el.hidden = msg === null;
    if (input) {
      if (msg) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
  };
  const syncProvider = () => {
    ackBox.hidden = provider !== 'sandbox';
    scenarioBox.hidden = !options.allowScenarios || provider === 'sandbox';
    sandboxNote.hidden = provider !== 'sandbox';
    sandboxNote.textContent =
      provider === 'sandbox'
        ? `This will charge a flat ${formatKes(SANDBOX_CHARGE_KES)} test, whatever the amount above. It is kept out of the balance.`
        : '';
  };
  const hintFor: Record<ProviderId, [string, string]> = {
    simulator: [P.simulator, P.simulatorHint],
    gateway: [P.gateway, P.gatewayHint],
    sandbox: [P.sandbox, P.sandboxHint],
  };
  const providerCards = h(
    'fieldset',
    null,
    h('legend', null, P.how),
    ...options.providers.map((p) =>
      h(
        'div',
        { class: 'check' },
        h('input', {
          type: 'radio',
          name: 'provider',
          value: p,
          id: `${ids.ack}-prov-${p}`,
          checked: p === 'simulator',
          onchange: () => {
            provider = p;
            syncProvider();
          },
        }),
        h(
          'label',
          { for: `${ids.ack}-prov-${p}` },
          h('strong', null, hintFor[p][0]),
          h('br'),
          h('span', { class: 'muted' }, hintFor[p][1]),
        ),
      ),
    ),
  );

  const submit = button(P.send, { kind: 'primary', type: 'submit', block: true });
  const quick: HTMLElement[] = [];
  if (c.presetKes === undefined) {
    if (c.dueNowKes > 0)
      quick.push(
        button(`Due now ${formatKes(c.dueNowKes)}`, {
          small: true,
          onclick: () => (amountInput.value = String(c.dueNowKes)),
        }),
      );
    quick.push(
      button(`Everything ${formatKes(c.owedKes)}`, {
        small: true,
        onclick: () => (amountInput.value = String(c.owedKes)),
      }),
    );
  }
  const form = h(
    'form',
    { class: 'form', novalidate: true, 'aria-label': P.title },
    summary,
    h(
      'div',
      { class: 'field' },
      h('label', { for: ids.amount }, P.amount),
      h(
        'p',
        { class: 'hint', id: `${ids.amount}-hint` },
        P.amountHint(formatKes(c.dueNowKes), formatKes(c.owedKes)),
      ),
      h('div', { class: 'input-prefix' }, h('span', { 'aria-hidden': 'true' }, 'KES'), amountInput),
      amountErr,
      quick.length ? h('div', { class: 'cluster no-print' }, ...quick) : null,
    ),
    h(
      'div',
      { class: 'field' },
      h('label', { for: ids.phone }, P.phone),
      h('p', { class: 'hint', id: `${ids.phone}-hint` }, P.phoneHint),
      phoneInput,
      phoneErr,
    ),
    providerCards,
    sandboxNote,
    ackBox,
    scenarioBox,
    submit,
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    replace(summary);
    setErr(amountErr, amountInput, null);
    setErr(phoneErr, phoneInput, null);
    ackErr.hidden = true;
    const amount = parseKes(amountInput.value);
    let first: HTMLElement | null = null;
    if (amount === null || amount < 1) {
      setErr(amountErr, amountInput, S.errors.wholeShillings);
      first = amountInput;
    } else if (amount > c.owedKes) {
      setErr(amountErr, amountInput, `Enter up to ${formatKes(c.owedKes)}, which is what is owed.`);
      first = amountInput;
    } else if (provider === 'gateway' && amount > MOCK_GATEWAY_CAP_KES) {
      setErr(
        amountErr,
        amountInput,
        `The mock gateway takes up to ${formatKes(MOCK_GATEWAY_CAP_KES)} a payment. Pay part now, or use the simulator.`,
      );
      first = amountInput;
    }
    if (phoneInput.value.trim() === '') {
      setErr(phoneErr, phoneInput, S.errors.phone);
      first ??= phoneInput;
    }
    if (provider === 'sandbox' && !ack.checked) {
      ackErr.textContent = S.errors.tick;
      ackErr.hidden = false;
      first ??= ack;
    }
    if (first || amount === null) {
      replace(summary, notice('bad', S.errors.fixCount(1)));
      first?.focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = P.sending;
    try {
      const body = {
        planId: c.planId,
        amountKes: amount,
        phone: phoneInput.value,
        provider,
        ...(options.allowScenarios && provider !== 'sandbox' ? { scenario: scenario.value } : {}),
        sandboxAcknowledged: provider === 'sandbox' && ack.checked,
      };
      // One key per distinct request: a double tap or a retry after a lost answer cannot create a second payment.
      const view = await api.post<PayRequestView>(
        '/api/pay/requests',
        body,
        keyFor(keys, 'pay', { ...body, phone: '' }),
      );
      form.hidden = true;
      showProgress(view);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ApiError && err.field === 'phone') {
        setErr(phoneErr, phoneInput, msg);
        phoneInput.focus();
      } else if (err instanceof ApiError && err.field === 'amount') {
        setErr(amountErr, amountInput, msg);
        amountInput.focus();
      } else {
        const n = notice('bad', P.failed, msg);
        n.setAttribute('tabindex', '-1');
        replace(summary, n);
        n.focus();
      }
      submit.disabled = false;
      submit.textContent = P.send;
    }
  });

  const resumable = existing.find((r) => r.status === 'pending' || r.status === 'creating');
  append(root, [
    h('h2', { id: 'pay-h', class: 'sr-only' }, P.title),
    h('p', { class: 'muted' }, P.lead),
    !navigator.onLine
      ? notice('warn', null, 'You are offline. Connect to the internet to send a prompt.')
      : null,
    resumable ? notice('info', null, 'A payment was already in progress. Here it is.') : null,
    stage,
  ]);
  if (resumable) showProgress(resumable);
  else root.append(form);
  return root;
}
