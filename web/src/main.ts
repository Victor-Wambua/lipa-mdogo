import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/print.css';
import { startDemo, type Demo } from './runtime/runtime.ts';
import { DEMO_PIN } from '../../server/seed/seed.ts';
import { buildShell } from './shell.ts';
import { signInPage } from './pages/signin.ts';
import { todayPage } from './pages/today.ts';
import { counterPage, customerHome, plansPage } from './pages/plans.ts';
import { planPage } from './pages/plan.ts';
import { newPlanPage } from './pages/newPlan.ts';
import { inboxPage } from './pages/inbox.ts';
import { remindersPage } from './pages/reminders.ts';
import { setupPage } from './pages/setup.ts';
import { recordsPage } from './pages/records.ts';
import { morePage } from './pages/more.ts';
import {
  agreementPage,
  certificatePage,
  handbackPage,
  receiptPage,
  statementPage,
} from './pages/docs.ts';
import { ApiError, onSessionEnd } from './lib/api.ts';
import { h } from './lib/dom.ts';
import { route, start, type RenderResult } from './lib/router.ts';
import { allowed, clearLocal, current, restore } from './lib/session.ts';
import { showUpdateBanner, watchForUpdate } from './lib/swUpdate.ts';
import { S } from './strings.ts';
import { notice } from './lib/components.ts';
import { announce, clearToasts } from './lib/announce.ts';
import type { Permission } from '../../shared/permissions.ts';

const boot = document.getElementById('boot');
const mount = document.getElementById('app') as HTMLElement;

const SESSION_KEY = 'lipa-mdogo-demo:session';
const hadSession = (): boolean => {
  try {
    return sessionStorage.getItem(SESSION_KEY) !== null;
  } catch {
    return false;
  }
};

async function main(): Promise<void> {
  // The sign-in page is painted at once. The demo's database finishes starting behind it, and signing in waits for that.
  const demoReady = startDemo();
  demoReady.catch(() => undefined);
  let real: Demo | null = null;
  const demo: Demo = {
    persistence: () => real?.persistence() ?? 'saved',
    seededOn: '',
    pin: DEMO_PIN,
    reset: async () => (await demoReady).reset(),
  };
  let signedOutReason: 'locked' | 'signed_out' | null = null;
  let sessionLive = false;
  const shell = buildShell(demo, () => showSignIn(null));
  mount.replaceChildren(shell.root);
  if (!hadSession()) {
    boot?.remove();
    showSignIn(null, false);
  }

  function showSignIn(reason: 'locked' | 'signed_out' | null, moveFocus = true): void {
    sessionLive = false;
    clearToasts();
    clearLocal();
    shell.root.querySelector('.frame')?.classList.add('no-nav');
    shell.root.querySelector('.nav')?.replaceChildren();
    shell.root.querySelector('.who')?.replaceChildren();
    shell.root.querySelector('.clock')?.setAttribute('hidden', '');
    shell.outlet.replaceChildren(signInPage(demo, () => void begin(), reason, demoReady));
    document.title = `${S.signin.title} · ${S.app}`;
    // Not on the first paint: focus there would put the skip link behind the reader's starting point.
    if (moveFocus) (document.getElementById('page-title') as HTMLElement | null)?.focus();
  }

  onSessionEnd((reason) => {
    // Several requests can fail together when a session ends. The first one names the reason; the rest are ignored.
    if (!sessionLive) return;
    sessionLive = false;
    signedOutReason = reason;
    showSignIn(reason);
    announce(reason === 'locked' ? S.signin.locked : S.signin.signedOut);
  });

  async function begin(): Promise<void> {
    const me = await restore();
    if (!me) return showSignIn(signedOutReason);
    signedOutReason = null;
    sessionLive = true;
    shell.root.querySelector('.frame')?.classList.remove('no-nav');
    shell.mountAuthed();
    registerRoutes();
    location.hash = location.hash && location.hash !== '#/signin' ? location.hash : '#/';
    start(shell.outlet, {
      notFound: () => ({
        title: 'Not found',
        node: h(
          'div',
          { class: 'stack' },
          h('h1', { id: 'page-title', tabindex: '-1' }, S.errors.notFound),
          h('a', { href: '#/' }, 'Go to the start'),
        ),
      }),
      after: (path) => {
        shell.setActive(path);
        const heading = document.getElementById('page-title');
        (heading ?? shell.outlet).focus();
        window.scrollTo(0, 0);
      },
    });
  }

  const wrap =
    (fn: (q: URLSearchParams, p: Record<string, string>) => Promise<RenderResult> | RenderResult) =>
    async (c: {
      query: URLSearchParams;
      params: Record<string, string>;
    }): Promise<RenderResult | null> => {
      try {
        return await fn(c.query, c.params);
      } catch (e) {
        // The session ended while loading: the sign-in page is already showing, so leave it alone.
        if (e instanceof ApiError && e.status === 401) return null;
        return {
          title: 'Problem',
          node: h(
            'div',
            { class: 'stack' },
            h('h1', { id: 'page-title', tabindex: '-1' }, S.errors.loadFailed),
            notice('bad', null, e instanceof Error ? e.message : S.errors.loadFailedHint),
            h(
              'button',
              { class: 'btn', type: 'button', onclick: () => location.reload() },
              S.common.retry,
            ),
          ),
        };
      }
    };

  let registered = false;
  const denied = (): RenderResult => ({
    title: 'Not allowed',
    node: h(
      'div',
      { class: 'stack' },
      h('h1', { id: 'page-title', tabindex: '-1' }, S.errors.forbidden),
      h('a', { href: '#/' }, 'Go to the start'),
    ),
  });
  const role = () => current()?.user.role;
  function registerRoutes(): void {
    if (registered) return;
    registered = true;
    /** A route that needs a permission: checked here for the screen, and again by the server for every request it makes. */
    const needs = (
      p: Permission,
      fn: (
        q: URLSearchParams,
        params: Record<string, string>,
      ) => Promise<RenderResult> | RenderResult,
    ) => wrap(async (q, params) => (allowed(p) ? await fn(q, params) : denied()));
    route(
      '/',
      wrap(async () => {
        const r = role();
        return r === 'customer' ? customerHome() : r === 'attendant' ? counterPage() : todayPage();
      }),
    );
    route(
      '/plans',
      needs('plan.view', (q) => plansPage(q)),
    );
    route(
      '/plan/:id',
      wrap((q, p) => planPage(Number(p.id), q)),
    );
    route(
      '/new',
      needs('plan.create', (q) => newPlanPage(q)),
    );
    route(
      '/inbox',
      needs('exception.view', () => inboxPage()),
    );
    route(
      '/reminders',
      needs('reminder.view', () => remindersPage()),
    );
    route(
      '/setup',
      needs('setup.manage', () => setupPage()),
    );
    route(
      '/records',
      needs('audit.view', () => recordsPage()),
    );
    route(
      '/more',
      needs('plan.view', () => morePage()),
    );
    route(
      '/receipt/:id',
      wrap((_q, p) => receiptPage(Number(p.id))),
    );
    route(
      '/statement/:id',
      wrap((_q, p) => statementPage(Number(p.id))),
    );
    route(
      '/agreement/:id',
      wrap((_q, p) => agreementPage(Number(p.id))),
    );
    route(
      '/certificate/:id',
      wrap((_q, p) => certificatePage(Number(p.id))),
    );
    route(
      '/handback/:id',
      needs('plan.view', (_q, p) => handbackPage(Number(p.id))),
    );
  }

  real = await demoReady;
  if (await restore()) {
    boot?.remove();
    await begin();
  } else if (boot?.isConnected) {
    boot.remove();
    showSignIn(null, false);
  }

  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    // The page may have finished loading while the demo database was starting, so do not wait for a `load` that already happened.
    const register = () =>
      navigator.serviceWorker
        .register(`${import.meta.env.BASE_URL}sw.js`)
        .then((registration) =>
          watchForUpdate(navigator.serviceWorker, registration, () => showUpdateBanner(document)),
        )
        .catch(() => undefined);
    if (document.readyState === 'complete') void register();
    else window.addEventListener('load', () => void register());
  }
}

main().catch((err: unknown) => {
  console.error(err);
  const message = `The demo could not start in this browser (${err instanceof Error ? err.message : 'unknown error'}). It needs a recent browser with WebAssembly. Try a private window if storage is blocked.`;
  mount.replaceChildren(
    h('div', { class: 'boot', role: 'alert' }, h('h1', null, S.app), h('p', null, message)),
  );
  boot?.remove();
});
