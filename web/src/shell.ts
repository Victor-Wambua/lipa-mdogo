import type { Role } from '../../shared/permissions.ts';
import { formatDateLong } from '../../shared/time.ts';
import type { Demo } from './runtime/runtime.ts';
import { S } from './strings.ts';
import { ApiError, api } from './lib/api.ts';
import { announce, mountLive, toast } from './lib/announce.ts';
import { button, confirmDialog } from './lib/components.ts';
import { h } from './lib/dom.ts';
import { refresh } from './lib/router.ts';
import { current, restore, signOut } from './lib/session.ts';

interface NavItem {
  href: string;
  label: string;
  /** Shown in the phone bottom bar. The rest sit under More. */
  primary?: boolean;
  match?: (path: string) => boolean;
}

const is =
  (...prefixes: string[]) =>
  (p: string) =>
    prefixes.some((x) => p === x || p.startsWith(`${x}/`));

const OWNER_NAV: NavItem[] = [
  { href: '/', label: S.nav.today, primary: true, match: (p) => p === '/' },
  { href: '/plans', label: S.nav.plans, primary: true, match: is('/plans', '/plan') },
  { href: '/new', label: S.nav.newPlan, primary: true, match: is('/new') },
  { href: '/inbox', label: S.nav.inbox, primary: true, match: is('/inbox') },
  {
    href: '/more',
    label: S.nav.more,
    primary: true,
    match: is('/more', '/reminders', '/setup', '/records'),
  },
];
const ATTENDANT_NAV: NavItem[] = [
  { href: '/', label: S.nav.counter, primary: true, match: (p) => p === '/' },
  { href: '/new', label: S.nav.newPlan, primary: true, match: is('/new') },
  { href: '/plans', label: S.nav.plans, primary: true, match: is('/plans', '/plan') },
  { href: '/more', label: S.nav.more, primary: true, match: is('/more', '/reminders') },
];
const VIEWER_NAV: NavItem[] = [
  { href: '/', label: S.nav.today, primary: true, match: (p) => p === '/' },
  { href: '/plans', label: S.nav.plans, primary: true, match: is('/plans', '/plan') },
  { href: '/inbox', label: S.nav.inbox, primary: true, match: is('/inbox') },
  { href: '/more', label: S.nav.more, primary: true, match: is('/more', '/reminders', '/records') },
];
const CUSTOMER_NAV: NavItem[] = [
  {
    href: '/',
    label: S.nav.myPlans,
    primary: true,
    match: (p) => p === '/' || is('/plan', '/pay')(p),
  },
];

export const navFor = (r: Role): NavItem[] =>
  r === 'owner'
    ? OWNER_NAV
    : r === 'attendant'
      ? ATTENDANT_NAV
      : r === 'viewer'
        ? VIEWER_NAV
        : CUSTOMER_NAV;

export interface Shell {
  root: HTMLElement;
  outlet: HTMLElement;
  setActive: (path: string) => void;
  mountAuthed: () => void;
  refreshClock: () => void;
}

export function buildShell(demo: Demo, onSignedOut: () => void): Shell {
  const root = h('div', { class: 'app' });
  const outlet = h('main', { id: 'main', tabindex: '-1' });
  const nav = h('nav', { class: 'nav no-print', 'aria-label': S.nav.label });
  const who = h('div', { class: 'who' });
  const frame = h('div', { class: 'frame' }, nav, outlet);

  // The demo bar is one line: what this is, the demo date, and a Details button. Everything else sits behind it.
  const demoLabel = h('span', null, h('strong', null, S.demo.label), ' · ', S.demo.short);
  const clockLine = h('span', { class: 'demo-clock-line', hidden: true });
  const clockBox = h('div', {
    class: 'clock stack-s',
    hidden: true,
    role: 'group',
    'aria-label': S.demo.clockLabel,
  });
  const detailsPanel = h(
    'div',
    { id: 'demo-details', class: 'demo-details stack-s', hidden: true },
    h('p', null, S.demo.statement),
    clockBox,
    h('h2', { class: 'demo-try-h' }, S.demo.tryTitle),
    h('ol', null, ...S.demo.steps.map((step) => h('li', null, step))),
    h(
      'div',
      { class: 'cluster' },
      button(S.demo.reset, {
        small: true,
        onclick: () =>
          confirmDialog(
            S.demo.resetConfirmTitle,
            [h('p', null, S.demo.resetConfirmBody)],
            S.demo.reset,
            () => demo.reset(),
            true,
          ),
      }),
      h('a', { href: 'https://github.com/Victor-Wambua/lipa-mdogo' }, S.footer.source),
    ),
  );
  const detailsToggle = h(
    'button',
    {
      type: 'button',
      class: 'btn btn--small',
      'aria-expanded': 'false',
      'aria-controls': 'demo-details',
      onclick: () => {
        const open = detailsToggle.getAttribute('aria-expanded') !== 'true';
        detailsToggle.setAttribute('aria-expanded', String(open));
        detailsPanel.hidden = !open;
      },
    },
    S.demo.details,
  );
  const demoBar = h(
    'aside',
    { class: 'demo-bar no-print', 'aria-label': 'About this demo' },
    h('div', { class: 'demo-line' }, h('p', null, demoLabel, clockLine), detailsToggle),
    detailsPanel,
  );

  const top = h(
    'header',
    { class: 'top' },
    h('a', { class: 'wordmark', href: '#/' }, 'Lipa ', h('span', null, 'Mdogo')),
    who,
  );
  const foot = h(
    'footer',
    { class: 'foot' },
    h('p', null, S.footer.line),
    h('p', null, S.footer.privacy),
    h('p', { class: 'no-print' }, h('span', { id: 'persist-note' }, '')),
  );

  root.append(
    h(
      'a',
      {
        class: 'skip',
        href: '#main',
        onclick: (e: Event) => {
          e.preventDefault();
          outlet.focus();
        },
      },
      'Skip to content',
    ),
    demoBar,
    top,
    frame,
    foot,
  );
  mountLive(root);

  const note = foot.querySelector('#persist-note') as HTMLElement;
  setInterval(() => {
    note.textContent = demo.persistence() === 'memory' ? S.demo.notSaved : '';
  }, 4000);

  // The phone navigation bar can grow (large text wraps its items), so the page keeps clear of it by its real height.
  if (typeof ResizeObserver !== 'undefined') {
    // Applied on the next frame: changing layout inside the observer's own callback makes WebKit report a resize loop.
    new ResizeObserver(() =>
      requestAnimationFrame(() => {
        const fixed = getComputedStyle(nav).position === 'fixed';
        document.documentElement.style.setProperty(
          '--nav-h',
          fixed ? `${nav.offsetHeight}px` : '0px',
        );
      }),
    ).observe(nav);
  }

  /** The labelled demo clock: always shows the demo date on the bar; the owner can move it forward under Details. */
  function refreshClock(): void {
    const me = current();
    if (!me?.demo) {
      demoLabel.hidden = false;
      clockLine.hidden = true;
      clockBox.hidden = true;
      return;
    }
    // Signed in: the one line is the demo clock itself, labelled as such.
    demoLabel.hidden = true;
    clockLine.hidden = false;
    clockBox.hidden = false;
    clockLine.replaceChildren(
      h('strong', null, `${S.demo.clockLabel}: `),
      h('span', { id: 'demo-date' }, formatDateLong(me.today)),
      me.demoOffsetDays > 0 ? ` (+${me.demoOffsetDays} d)` : '',
    );
    const moves = [1, 7, 30];
    const controls =
      me.user.role === 'owner'
        ? h(
            'div',
            { class: 'cluster', role: 'group', 'aria-label': S.demo.clockMove },
            h('span', { class: 'muted' }, `${S.demo.clockMove}:`),
            ...moves.map((n) =>
              button(`+${S.demo.clockDays(n)}`, {
                small: true,
                ariaLabel: `${S.demo.clockMove} ${S.demo.clockDays(n)}`,
                onclick: async (e) => {
                  const btn = e.currentTarget as HTMLButtonElement;
                  btn.disabled = true;
                  try {
                    const r = await api.post<{ today: string; day: { feesAssessed: number } }>(
                      '/api/demo/clock',
                      { days: n },
                    );
                    await restore();
                    refreshClock();
                    toast(S.demo.clockDone(formatDateLong(r.today), r.day.feesAssessed));
                    refresh();
                  } catch (err) {
                    toast(err instanceof ApiError ? err.message : S.errors.notSaved);
                  } finally {
                    btn.disabled = false;
                  }
                },
              }),
            ),
          )
        : null;
    clockBox.replaceChildren(
      h('h2', { class: 'demo-try-h' }, S.demo.clockLabel),
      h(
        'p',
        null,
        `${formatDateLong(me.today)} (${S.demo.clockAhead(me.demoOffsetDays)}). ${S.demo.clockNote}`,
      ),
      ...(controls ? [controls] : []),
    );
  }

  function mountAuthed(): void {
    const me = current();
    if (!me) return;
    who.replaceChildren(
      h('span', null, h('strong', null, me.user.name), ' · ', S.roles[me.user.role]),
      button(S.top.signOut, {
        small: true,
        onclick: async () => {
          await signOut();
          announce('Signed out.');
          onSignedOut();
        },
      }),
    );
    const list = h('ul', null);
    for (const i of navFor(me.user.role))
      list.append(h('li', null, h('a', { href: `#${i.href}`, 'data-path': i.href }, i.label)));
    nav.replaceChildren(list);
    refreshClock();
  }

  function setActive(path: string): void {
    const me = current();
    if (!me) return;
    for (const a of nav.querySelectorAll('a')) {
      const href = a.getAttribute('data-path') ?? '';
      const item = navFor(me.user.role).find((i) => i.href === href);
      if (item?.match?.(path)) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  }

  return { root, outlet, setActive, mountAuthed, refreshClock };
}
