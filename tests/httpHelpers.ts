import { createApp } from '../server/app.ts';
import { createUser } from '../server/auth.ts';
import { DEFAULT_CONFIG, type Config } from '../server/config.ts';
import type { Db } from '../server/db/core.ts';
import { createDemoClock, type DemoClock } from '../server/domain/clock.ts';
import { createSimulator } from '../server/gateway/simulator.ts';
import type { Gateways } from '../server/domain/payRequests.ts';
import { ctxFor, fixedClock, openTestDb, OWNER, seedWorld, type World } from './helpers.ts';

export const TEST_CONFIG: Config = {
  ...DEFAULT_CONFIG,
  phoneHashKey: 'test-phone-key-not-a-secret',
  pbkdf2Iterations: 1000,
  allowScenarios: true,
};

export interface Reply {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper: JSON bodies are asserted field by field
  body: any;
  headers: Headers;
}

/** A browser stand-in: keeps the session cookie and the CSRF token, and sends requests straight to the app. */
export class Client {
  cookie = '';
  csrf = '';
  private n = 0;
  constructor(private readonly app: ReturnType<typeof createApp>) {}

  async call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (this.csrf && method !== 'GET' && !('x-csrf-token' in h)) h['x-csrf-token'] = this.csrf;
    if (body !== undefined) h['content-type'] = 'application/json';
    if (method !== 'GET' && !('idempotency-key' in h) && !('Idempotency-Key' in h)) {
      this.n += 1;
      h['Idempotency-Key'] = `auto-key-${this.n}-${Math.random().toString(16).slice(2)}`;
    }
    const res = await this.app.request(`http://lipa.test${path}`, {
      method,
      headers: { host: 'lipa.test', ...h },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const pair = line.split(';')[0] as string;
      this.cookie = /Max-Age=0|expires=Thu, 01 Jan 1970/i.test(line) ? '' : pair;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same reason
    let parsed: any = null;
    try {
      parsed = await res.json();
    } catch {
      /* no body */
    }
    return { status: res.status, body: parsed, headers: res.headers };
  }
  get = (path: string) => this.call('GET', path);
  post = (path: string, body: unknown, headers?: Record<string, string>) =>
    this.call('POST', path, body, headers);
  put = (path: string, body: unknown) => this.call('PUT', path, body);

  async signIn(username: string, pin: string) {
    const r = await this.post('/api/auth/login', { username, pin });
    if (r.status === 200) this.csrf = r.body.data.csrf;
    return r;
  }
}

export interface Rig {
  db: Db;
  app: ReturnType<typeof createApp>;
  clock: ReturnType<typeof fixedClock>;
  demoClock: DemoClock;
  world: World;
  gateways: Gateways;
  client: (username?: string, pin?: string) => Promise<Client>;
  config: Config;
}

export const PIN = '246810';

export async function rig(opts: { date?: string; demo?: boolean } = {}): Promise<Rig> {
  const db = await openTestDb();
  const clock = fixedClock(opts.date ?? '2026-11-28');
  const world = await seedWorld(db, { date: opts.date });
  const config: Config = { ...TEST_CONFIG, demo: opts.demo ?? false };
  const gateways: Gateways = {
    simulator: createSimulator({ now: clock.now }),
    gateway: createSimulator({ now: clock.now, cap: 1_000 }),
  };
  const demoClock = createDemoClock(db, clock.now);
  const app = createApp({
    db,
    config,
    now: demoClock.now,
    sessionNow: clock.now,
    gateways,
    demoClock,
  });
  const ctx = ctxFor(db, clock, OWNER);
  const mk = (
    username: string,
    name: string,
    role: 'owner' | 'attendant' | 'viewer' | 'customer',
    customerId: number | null,
  ) => createUser(ctx, config, { username, name, role, pin: PIN, customerId });
  await mk('owner', 'Olive Owner', 'owner', null);
  await mk('attendant', 'Asha Attendant', 'attendant', null);
  await mk('viewer', 'Vera Viewer', 'viewer', null);
  await mk('customer', 'Test Customer', 'customer', world.customerId);
  return {
    db,
    app,
    clock,
    demoClock,
    world,
    gateways,
    config,
    client: async (username, pin = PIN) => {
      const c = new Client(app);
      if (username) {
        const r = await c.signIn(username, pin);
        if (r.status !== 200)
          throw new Error(`sign-in failed for ${username}: ${JSON.stringify(r.body)}`);
      }
      return c;
    },
  };
}
