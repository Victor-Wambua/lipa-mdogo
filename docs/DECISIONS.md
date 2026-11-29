# Decisions

Short records: context, options, decision, consequences. Written before the code; later edits are marked.

## ADR 1. Real server code running in the browser (Pattern A)

**Context.** The demo must work with no hosting and no shared state, and a reviewer should read the same code a
real deployment would run.
**Options.** (a) A mock API in the front end. (b) A Cloudflare Worker with D1. (c) The real Hono app and SQL
schema, with SQLite compiled to WebAssembly in the page and `fetch('/api/*')` answered by the app inside the page.
**Decision.** (c). The domain, the routes and the schema are plain TypeScript with no Node import; a small shim
swaps the database handle and the cookie jar. The database file is kept in IndexedDB.
**Consequences.** Every rule is enforced by code a Node server would also run, and tests run against real SQLite
(Node's built-in `node:sqlite`, and again on sql.js). The price is the WebAssembly download, which is why
first-load transfer is above 300 KB (see ACCEPTANCE F1). Per-visitor state, so a Reset control is mandatory.

## ADR 2. Money is whole shillings, and the plan fee is flat

**Decision.** Every amount is an integer number of Kenyan shillings (`MAX_KES` = 10,000,000). No floats anywhere
near money. The only cost of paying over time is one **flat plan fee** in shillings, stated before agreement,
spread over the instalments. No interest, ever.
**Consequences.** `deposit + sum(instalments) = cash price + plan fee`, exactly, and is a property test. The app
cannot describe an APR, which is the point: it is for a seller deferring payment for its own goods.

## ADR 3. One rounding rule, defined once

**Decision.** Deposit = cash price × percent ÷ 100, rounded half up (`roundDiv`). The balance (cash price − deposit)
and the plan fee are each divided over _n_ instalments with the integer quotient, and **the remainder goes to the
final instalment**. Nothing else rounds.
**Consequences.** Instalments 1 to n-1 are equal; the last is larger by less than n shillings for each of the two
parts. Property tests cover every n from 1 to 26 and prices up to the cap.

## ADR 4. Due dates are computed from the agreement date, not chained

**Context.** Monthly plans starting on 31 January must not drift (31 Jan, 28 Feb, 28 Mar...).
**Decision.** Instalment _k_ is due on `anchor + 7k days` (weekly) or on the anchor's day of month, in month
_anchor + k_, clamped to that month's last day (monthly). Computed from the anchor each time. Nairobi calendar
dates (`YYYY-MM-DD`); no `Date.now()` in logic; the clock is injected.
**Consequences.** 31 Jan, 28 Feb (29 in a leap year), 31 Mar. Property test over every day of three years.

## ADR 5. Allocation order is fixed and pure

**Decision.** A payment goes to: (1) outstanding late fees, oldest first; (2) instalments due on or before today
(the deposit is due on the agreement date), oldest first; (3) the remainder is the **excess**, handled by shop
setting: `reduce_final` applies it to the last instalments backwards, `credit` holds it as a visible credit that
is applied to the next instalment when it falls due. `allocate()` is a pure function; the server only persists
its result.
**Consequences.** Allocations sum to the payment (minus credit held); nothing is ever negative. A payment that
covers a late fee only is valid and leaves the instalment untouched.

## ADR 6. Late fees: once per instalment, capped twice, assessed by a day job

**Decision.** A fee is assessed when an instalment is unpaid **at 00:00 Nairobi on the day after its last
grace day**. Fee = min(flat fee, per-instalment cap, total cap remaining). One fee row per instalment (a unique
constraint, so running the job twice charges once). Fees are not instalments, so a fee cannot be late. The
total cap is also limited to 10 % of the cash price by a guardrail, so a template cannot be set to punish.
**Options considered.** Assess on read (side effects on GET; rejected). Assess on any click (non-deterministic;
rejected). Assess from a day job (`days` table, idempotent per date): chosen. In the demo the job runs when the
demo clock moves; a deployment would run it from a scheduled trigger at 00:05 Nairobi.
**Consequences.** A payment at 23:59 on the last grace day is on time; at 00:00 it is late. Tested at the boundary.

## ADR 6a. Days late are counted from the due date

Portfolio-at-risk buckets (1 to 7, 8 to 30, over 30 days) count days since the **due date**, not since grace
ended. Grace only delays the fee. The bucket holds the _whole outstanding balance_ of a plan whose oldest
overdue instalment is in that bucket, the usual "portfolio at risk" meaning. Overdue amount is only the overdue instalments.

## ADR 7. Agreed terms are never edited; due dates are versioned

**Decision.** `schedule_items` hold immutable amounts. Due dates live in `item_due_dates` per `plan_versions`
row. Version 1 is the agreement. A reschedule inserts version _n+1_ with new dates and keeps the old rows.
Triggers refuse UPDATE and DELETE on agreed versions, items, allocations, receipts, journal and audit rows.
**Consequences.** "What was agreed" is always answerable. A reschedule shifts the chosen instalment and every
later unpaid one by the same number of days (at most 60), so spacing is preserved. A late fee already assessed stays.

## ADR 8. The agreement is what was shown, proven by a hash

**Decision.** Plan creation is two steps: `quote` (pure, writes nothing) returns the terms, the plain-language
summary and its SHA-256; `create` must echo that hash, plus the customer's typed phone number. The server
regenerates the summary from current terms and refuses if the hash differs. Amounts are never taken from the client.
**Consequences.** A template edited between quote and confirm cannot silently change what the customer saw.

## ADR 9. Phone numbers: keyed hash and mask only

The customer's number is stored as an HMAC (shop key) and a masked copy (`2547****678`). The pay form asks for the
number each time and sends it to the gateway; it is not stored. A unique index on the hash makes a duplicate
customer phone a clear error. Real use needs consent and a stated retention period (PRODUCT.md §8).

## ADR 10. The gateway decides; the app never marks paid early

Same rules as the sibling projects: idempotency key persisted before the call; poll with back-off; "confirming"
until `succeeded`; `needs_review` and late success go to the exceptions queue and are **never** auto-applied;
recording is idempotent by gateway payment id and receipt. A sandbox payment is a flat KES 1 **test**: it gets a
separate `T-` receipt series and touches no balance and no journal.

## ADR 11. Demo clock

A demo has to show lateness without waiting. The owner can move a **labelled** demo clock forward by whole days;
the offset is stored in the database and added to the injected clock. It is refused unless the app was started
in demo mode, never moves backwards (the journal is append-only; Reset demo goes back), and runs the day job for
each day passed. Every plan and receipt shows the demo date with its offset.

## ADR 12. Exceptions instead of guesses

Anything the software cannot decide safely goes to a person: gateway `needs_review`, a success after the plan is
complete (held as credit), a late success. Each item says what happened and what to do next.

## ADR 13. Dependencies

Runtime: `hono` (routes, MIT) and `sql.js` (SQLite as WebAssembly, MIT). Dev: TypeScript, Vite, tsx, ESLint,
Prettier, fast-check (property tests), Playwright and `@axe-core/playwright`, Lighthouse. No UI framework: the
page is built with a 70-line DOM helper, so nothing a customer name contains can become markup (a lint rule
forbids `innerHTML`). `npm audit` and licence results are in `docs/evidence/`.

## ADR 14. Hash routing, single build, no server rules

GitHub Pages cannot rewrite URLs, so routes are `#/...` and the base path is relative.

## What I would change with more time

1. **A real scheduler.** The demo runs the day job when the demo clock moves. A deployment needs a Worker cron
   at 00:05 Nairobi and an alert when a run is missed. Until then a missed day is caught up by the next run
   (assessment depends on state at the cut-off, not on the run time), but nobody is told.
2. **Customer-side proof.** A typed phone number is weak evidence of agreement. A one-time code sent to that phone
   would be stronger; it needs real SMS.
3. **Per-instalment fee component in allocation.** Payments are applied to an instalment as one amount; the
   plan-fee share is only separated when waiving on early settlement.
4. **Kiswahili.** All copy is in one module and numbers use `Intl`, but the translation is not written.
5. **Server-side export and deletion** of a customer's data under the DPA; the demo only resets everything.
6. **Per-instalment reminders actually sent**, behind a provider interface like the gateway's.
