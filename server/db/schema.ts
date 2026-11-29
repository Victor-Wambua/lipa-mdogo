import type { Db } from './core.ts';

/**
 * Schema, in numbered migrations. The money tables are append-only: triggers refuse UPDATE and DELETE.
 * Other triggers stop an allocation from exceeding its payment or its target, a waiver from exceeding
 * what is owed, late fees from exceeding either cap, a late fee from being charged on anything but an
 * instalment, a receipt number from skipping, a test payment from touching a balance, and a plan's
 * agreed terms from being edited. Equality of debits and credits is checked when an entry is posted
 * (`journal.ts`) and re-checked by `verifyBooks`.
 */
const APPEND_ONLY = [
  'plan_versions',
  'schedule_items',
  'item_due_dates',
  'payments',
  'receipts',
  'allocations',
  'fees',
  'waivers',
  'credits',
  'reminders',
  'journal_entries',
  'journal_lines',
  'audit_log',
  'days',
];

const MIGRATION_1 = `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE shops (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  place TEXT NOT NULL DEFAULT '' CHECK (length(place) <= 80),
  excess_mode TEXT NOT NULL DEFAULT 'reduce_final' CHECK (excess_mode IN ('reduce_final','credit')),
  waive_fee_on_settle INTEGER NOT NULL DEFAULT 0 CHECK (waive_fee_on_settle IN (0,1))
);

CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  phone_masked TEXT NOT NULL,
  phone_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  created_by INTEGER
);

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE CHECK (length(username) BETWEEN 2 AND 40),
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','attendant','viewer','customer')),
  pin_hash TEXT NOT NULL,
  customer_id INTEGER REFERENCES customers(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at INTEGER NOT NULL,
  CHECK ((role = 'customer') = (customer_id IS NOT NULL))
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE login_attempts (
  username TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE idempotency_keys (
  key TEXT NOT NULL,
  scope TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status INTEGER NOT NULL,
  response TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (key, scope)
);

CREATE TABLE products (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  cash_price_kes INTEGER NOT NULL CHECK (cash_price_kes BETWEEN 1 AND 10000000),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE plan_templates (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  deposit_percent INTEGER NOT NULL CHECK (deposit_percent BETWEEN 0 AND 95),
  instalments INTEGER NOT NULL CHECK (instalments BETWEEN 1 AND 26),
  frequency TEXT NOT NULL CHECK (frequency IN ('weekly','monthly')),
  grace_days INTEGER NOT NULL CHECK (grace_days BETWEEN 0 AND 14),
  plan_fee_kes INTEGER NOT NULL DEFAULT 0 CHECK (plan_fee_kes BETWEEN 0 AND 10000000),
  late_fee_flat_kes INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_flat_kes BETWEEN 0 AND 10000000),
  late_fee_cap_instalment_kes INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_cap_instalment_kes BETWEEN 0 AND 10000000),
  late_fee_cap_total_kes INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_cap_total_kes BETWEEN 0 AND 10000000),
  release_rule TEXT NOT NULL CHECK (release_rule IN ('deposit','half','completion')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE plans (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  product_name TEXT NOT NULL,
  template_id INTEGER NOT NULL REFERENCES plan_templates(id),
  template_name TEXT NOT NULL,
  -- the agreed terms: frozen by a trigger
  cash_price_kes INTEGER NOT NULL,
  deposit_percent INTEGER NOT NULL,
  plan_fee_kes INTEGER NOT NULL,
  instalments INTEGER NOT NULL,
  frequency TEXT NOT NULL,
  agreement_date TEXT NOT NULL,
  grace_days INTEGER NOT NULL,
  late_fee_flat_kes INTEGER NOT NULL,
  late_fee_cap_instalment_kes INTEGER NOT NULL,
  late_fee_cap_total_kes INTEGER NOT NULL,
  release_rule TEXT NOT NULL,
  excess_mode TEXT NOT NULL,
  waive_fee_on_settle INTEGER NOT NULL,
  total_owed_kes INTEGER NOT NULL,
  agreement_text TEXT NOT NULL,
  agreement_hash TEXT NOT NULL,
  confirmed_phone_masked TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by INTEGER,
  -- what changes
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','defaulted','cancelled')),
  status_reason TEXT NOT NULL DEFAULT '',
  status_at INTEGER,
  CHECK (total_owed_kes = cash_price_kes + plan_fee_kes)
);
CREATE INDEX plans_customer ON plans(customer_id);
CREATE INDEX plans_status ON plans(status);

CREATE TRIGGER plans_terms_are_frozen BEFORE UPDATE ON plans
WHEN NEW.code <> OLD.code OR NEW.customer_id <> OLD.customer_id OR NEW.product_id <> OLD.product_id
  OR NEW.product_name <> OLD.product_name OR NEW.template_id <> OLD.template_id
  OR NEW.cash_price_kes <> OLD.cash_price_kes OR NEW.deposit_percent <> OLD.deposit_percent
  OR NEW.plan_fee_kes <> OLD.plan_fee_kes OR NEW.instalments <> OLD.instalments
  OR NEW.frequency <> OLD.frequency OR NEW.agreement_date <> OLD.agreement_date
  OR NEW.grace_days <> OLD.grace_days OR NEW.late_fee_flat_kes <> OLD.late_fee_flat_kes
  OR NEW.late_fee_cap_instalment_kes <> OLD.late_fee_cap_instalment_kes
  OR NEW.late_fee_cap_total_kes <> OLD.late_fee_cap_total_kes OR NEW.release_rule <> OLD.release_rule
  OR NEW.excess_mode <> OLD.excess_mode OR NEW.waive_fee_on_settle <> OLD.waive_fee_on_settle
  OR NEW.total_owed_kes <> OLD.total_owed_kes OR NEW.agreement_text <> OLD.agreement_text
  OR NEW.agreement_hash <> OLD.agreement_hash OR NEW.confirmed_phone_masked <> OLD.confirmed_phone_masked
  OR NEW.created_at <> OLD.created_at
BEGIN SELECT RAISE(ABORT, 'the agreed terms of a plan are never edited'); END;
CREATE TRIGGER plans_no_delete BEFORE DELETE ON plans BEGIN SELECT RAISE(ABORT, 'plans are never deleted'); END;

CREATE TABLE plan_versions (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agreed','reschedule')),
  reason TEXT NOT NULL DEFAULT '' CHECK (length(reason) <= 300),
  request_id INTEGER,
  approved_by INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (plan_id, version)
);

CREATE TABLE schedule_items (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('deposit','instalment')),
  principal_kes INTEGER NOT NULL CHECK (principal_kes >= 0),
  fee_kes INTEGER NOT NULL CHECK (fee_kes >= 0),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  UNIQUE (plan_id, seq),
  CHECK (amount_kes = principal_kes + fee_kes)
);

CREATE TABLE item_due_dates (
  version_id INTEGER NOT NULL REFERENCES plan_versions(id),
  item_id INTEGER NOT NULL REFERENCES schedule_items(id),
  due_date TEXT NOT NULL,
  PRIMARY KEY (version_id, item_id)
);

CREATE TABLE payments (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes BETWEEN 1 AND 10000000),
  method TEXT NOT NULL CHECK (method IN ('mpesa_prompt','sandbox_test')),
  is_test INTEGER NOT NULL DEFAULT 0 CHECK (is_test IN (0,1)),
  source_ref TEXT NOT NULL UNIQUE,
  mpesa_receipt TEXT,
  payer_masked TEXT,
  received_at INTEGER NOT NULL,
  recorded_by INTEGER,
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  CHECK ((method = 'sandbox_test') = (is_test = 1))
);
CREATE UNIQUE INDEX payments_mpesa_receipt ON payments(mpesa_receipt) WHERE mpesa_receipt IS NOT NULL AND is_test = 0;
CREATE INDEX payments_plan ON payments(plan_id, received_at, id);

CREATE TABLE receipts (
  id INTEGER PRIMARY KEY,
  series TEXT NOT NULL CHECK (series IN ('R','T')),
  no INTEGER NOT NULL CHECK (no >= 1),
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  payment_id INTEGER NOT NULL UNIQUE REFERENCES payments(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  issued_at INTEGER NOT NULL,
  UNIQUE (series, no)
);
CREATE TRIGGER receipts_gapless BEFORE INSERT ON receipts
BEGIN
  SELECT RAISE(ABORT, 'receipt numbers must be gapless')
  WHERE NEW.no <> COALESCE((SELECT MAX(no) FROM receipts WHERE series = NEW.series), 0) + 1;
END;

CREATE TABLE fees (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  item_id INTEGER NOT NULL UNIQUE REFERENCES schedule_items(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  assessed_on TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- A late fee can be charged only on an instalment (never on the deposit, never on another fee), once,
-- and never above the plan's two caps.
CREATE TRIGGER fees_rules BEFORE INSERT ON fees
BEGIN
  SELECT RAISE(ABORT, 'a late fee can only be charged on an instalment of the same plan')
  WHERE (SELECT kind FROM schedule_items WHERE id = NEW.item_id) IS NOT 'instalment'
     OR (SELECT plan_id FROM schedule_items WHERE id = NEW.item_id) <> NEW.plan_id;
  SELECT RAISE(ABORT, 'late fee is above the per-instalment cap')
  WHERE NEW.amount_kes > (SELECT late_fee_cap_instalment_kes FROM plans WHERE id = NEW.plan_id)
     OR NEW.amount_kes > (SELECT late_fee_flat_kes FROM plans WHERE id = NEW.plan_id);
  SELECT RAISE(ABORT, 'late fees would exceed the total cap')
  WHERE (SELECT COALESCE(SUM(amount_kes),0) FROM fees WHERE plan_id = NEW.plan_id) + NEW.amount_kes
      > (SELECT late_fee_cap_total_kes FROM plans WHERE id = NEW.plan_id);
END;

CREATE TABLE payment_requests (
  id TEXT PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  provider TEXT NOT NULL CHECK (provider IN ('simulator','gateway','sandbox')),
  idem_key TEXT NOT NULL UNIQUE,
  gateway_payment_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('creating','pending','succeeded','failed','cancelled','timed_out','needs_review')),
  flags TEXT NOT NULL DEFAULT '[]',
  result_desc TEXT NOT NULL DEFAULT '',
  receipt TEXT,
  payment_id INTEGER REFERENCES payments(id),
  phone_masked TEXT,
  requested_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_polled_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX payment_requests_plan ON payment_requests(plan_id);

CREATE TABLE allocations (
  id INTEGER PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  item_id INTEGER REFERENCES schedule_items(id),
  fee_id INTEGER REFERENCES fees(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  created_at INTEGER NOT NULL,
  CHECK ((item_id IS NULL) <> (fee_id IS NULL))
);
CREATE INDEX allocations_item ON allocations(item_id);
CREATE INDEX allocations_fee ON allocations(fee_id);
CREATE INDEX allocations_payment ON allocations(payment_id);

CREATE TABLE waivers (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  kind TEXT NOT NULL CHECK (kind IN ('late_fee','plan_fee')),
  item_id INTEGER REFERENCES schedule_items(id),
  fee_id INTEGER REFERENCES fees(id),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  request_id INTEGER,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  CHECK ((item_id IS NULL) <> (fee_id IS NULL)),
  CHECK ((kind = 'late_fee') = (fee_id IS NOT NULL))
);

-- Allocations and waivers together never exceed what a target owes; an allocation never exceeds its payment;
-- a test payment never allocates; payment and target belong to the same plan.
CREATE TRIGGER allocations_rules AFTER INSERT ON allocations
BEGIN
  SELECT RAISE(ABORT, 'allocations exceed the payment')
  WHERE (SELECT COALESCE(SUM(amount_kes),0) FROM allocations WHERE payment_id = NEW.payment_id)
      > (SELECT amount_kes FROM payments WHERE id = NEW.payment_id);
  SELECT RAISE(ABORT, 'a test payment never touches a balance')
  WHERE (SELECT is_test FROM payments WHERE id = NEW.payment_id) = 1;
  SELECT RAISE(ABORT, 'allocations and waivers exceed the instalment')
  WHERE NEW.item_id IS NOT NULL
    AND (SELECT COALESCE(SUM(amount_kes),0) FROM allocations WHERE item_id = NEW.item_id)
      + (SELECT COALESCE(SUM(amount_kes),0) FROM waivers WHERE item_id = NEW.item_id)
      > (SELECT amount_kes FROM schedule_items WHERE id = NEW.item_id);
  SELECT RAISE(ABORT, 'allocations and waivers exceed the late fee')
  WHERE NEW.fee_id IS NOT NULL
    AND (SELECT COALESCE(SUM(amount_kes),0) FROM allocations WHERE fee_id = NEW.fee_id)
      + (SELECT COALESCE(SUM(amount_kes),0) FROM waivers WHERE fee_id = NEW.fee_id)
      > (SELECT amount_kes FROM fees WHERE id = NEW.fee_id);
  SELECT RAISE(ABORT, 'payment and target belong to different plans')
  WHERE (SELECT plan_id FROM payments WHERE id = NEW.payment_id) <>
    COALESCE((SELECT plan_id FROM schedule_items WHERE id = NEW.item_id), (SELECT plan_id FROM fees WHERE id = NEW.fee_id));
END;
CREATE TRIGGER waivers_rules AFTER INSERT ON waivers
BEGIN
  SELECT RAISE(ABORT, 'allocations and waivers exceed the instalment')
  WHERE NEW.item_id IS NOT NULL
    AND (SELECT COALESCE(SUM(amount_kes),0) FROM allocations WHERE item_id = NEW.item_id)
      + (SELECT COALESCE(SUM(amount_kes),0) FROM waivers WHERE item_id = NEW.item_id)
      > (SELECT amount_kes FROM schedule_items WHERE id = NEW.item_id);
  SELECT RAISE(ABORT, 'allocations and waivers exceed the late fee')
  WHERE NEW.fee_id IS NOT NULL
    AND (SELECT COALESCE(SUM(amount_kes),0) FROM allocations WHERE fee_id = NEW.fee_id)
      + (SELECT COALESCE(SUM(amount_kes),0) FROM waivers WHERE fee_id = NEW.fee_id)
      > (SELECT amount_kes FROM fees WHERE id = NEW.fee_id);
END;

-- Credit is money received that is not yet applied to anything. held - applied - refunded is the balance.
CREATE TABLE credits (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  kind TEXT NOT NULL CHECK (kind IN ('held','applied','refunded')),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  created_at INTEGER NOT NULL
);
CREATE INDEX credits_plan ON credits(plan_id);
CREATE TRIGGER credits_never_negative AFTER INSERT ON credits
BEGIN
  SELECT RAISE(ABORT, 'credit held would go below zero')
  WHERE (SELECT COALESCE(SUM(CASE WHEN kind = 'held' THEN amount_kes ELSE -amount_kes END),0)
         FROM credits WHERE payment_id = NEW.payment_id) < 0;
END;

CREATE TABLE reminders (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  item_id INTEGER NOT NULL REFERENCES schedule_items(id),
  kind TEXT NOT NULL CHECK (kind IN ('due_soon','overdue')),
  drafted_on TEXT NOT NULL,
  body TEXT NOT NULL,
  UNIQUE (item_id, kind, drafted_on)
);

CREATE TABLE days (
  date TEXT PRIMARY KEY,
  ran_at INTEGER NOT NULL,
  fees_count INTEGER NOT NULL,
  fees_total_kes INTEGER NOT NULL,
  credit_applied_kes INTEGER NOT NULL,
  reminders_count INTEGER NOT NULL
);

CREATE TABLE change_requests (
  id INTEGER PRIMARY KEY,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  kind TEXT NOT NULL CHECK (kind IN ('reschedule','early_settlement')),
  item_id INTEGER REFERENCES schedule_items(id),
  requested_date TEXT,
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 300),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','done')),
  decided_by INTEGER,
  decided_at INTEGER,
  decision_note TEXT NOT NULL DEFAULT '',
  settle_pay_kes INTEGER,
  settle_waive_kes INTEGER,
  valid_on TEXT,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  CHECK (kind <> 'reschedule' OR (item_id IS NOT NULL AND requested_date IS NOT NULL))
);
CREATE INDEX change_requests_plan ON change_requests(plan_id, status);

CREATE TABLE journal_entries (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref_type TEXT NOT NULL,
  ref_id INTEGER NOT NULL,
  memo TEXT NOT NULL DEFAULT '',
  total_kes INTEGER NOT NULL CHECK (total_kes > 0),
  created_by INTEGER
);
CREATE TABLE journal_lines (
  id INTEGER PRIMARY KEY,
  entry_id INTEGER NOT NULL REFERENCES journal_entries(id),
  account TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('D','C')),
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  plan_id INTEGER REFERENCES plans(id)
);
CREATE INDEX journal_lines_entry ON journal_lines(entry_id);
CREATE INDEX journal_lines_account ON journal_lines(account);
CREATE TRIGGER journal_lines_within_total AFTER INSERT ON journal_lines
BEGIN
  SELECT RAISE(ABORT, 'journal side exceeds the entry total')
  WHERE (SELECT COALESCE(SUM(amount_kes),0) FROM journal_lines WHERE entry_id = NEW.entry_id AND side = NEW.side)
      > (SELECT total_kes FROM journal_entries WHERE id = NEW.entry_id);
END;

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  actor_id INTEGER,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  request_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX audit_entity ON audit_log(entity, entity_id);

CREATE TABLE exceptions (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('gateway_review','credit_held')),
  plan_id INTEGER REFERENCES plans(id),
  source_ref TEXT NOT NULL UNIQUE,
  mpesa_receipt TEXT,
  amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
  raised_at INTEGER NOT NULL,
  phone_masked TEXT,
  details TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolution TEXT NOT NULL DEFAULT '',
  payment_id INTEGER REFERENCES payments(id),
  resolved_by INTEGER,
  resolved_at INTEGER
);
CREATE INDEX exceptions_status ON exceptions(status);
`;

const appendOnlyTriggers = (): string =>
  APPEND_ONLY.map(
    (t) => `
CREATE TRIGGER ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;
CREATE TRIGGER ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;`,
  ).join('\n');

/** Bump when the schema changes; the browser demo keeps its saved database only for the same version. */
export const SCHEMA_VERSION = 1;

export function migrate(db: Db): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const current = row?.user_version ?? 0;
  if (current >= SCHEMA_VERSION) return;
  db.exec('BEGIN');
  try {
    if (current < 1) {
      db.exec(MIGRATION_1);
      db.exec(appendOnlyTriggers());
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
