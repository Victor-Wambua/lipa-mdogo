import type { Clock } from '../../shared/time.ts';
import type { Role } from '../../shared/permissions.ts';
import type { Db } from '../db/core.ts';

export interface Actor {
  id: number | null;
  name: string;
  role: Role;
  /** Set for a customer account: the only customer whose plans it can see. */
  customerId: number | null;
}

/** Everything a domain function needs. Time and the actor are explicit; nothing reads a global clock. */
export interface Ctx {
  db: Db;
  /** Business time. In the demo it includes the labelled demo-clock offset. */
  now: Clock;
  actor: Actor;
  requestId: string;
}

export const SYSTEM_ACTOR: Actor = { id: null, name: 'System', role: 'owner', customerId: null };
