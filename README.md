# Lipa Mdogo

Instalment plans for small shops: a deposit, a schedule the customer can see, grace days, one capped late fee, payment by M-Pesa prompt, and an honest view of who is behind.

**[Live demo](https://victor-wambua.github.io/lipa-mdogo/)** | **[Source](https://github.com/Victor-Wambua/lipa-mdogo)** | **[Case study](docs/CASE-STUDY.md)**

| Phone, owner dashboard                                   | Phone, plan                                              | Desktop, plan                                              |
| -------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------- |
| ![Today at 390 px](docs/screenshots/today-390-light.png) | ![A plan at 390 px](docs/screenshots/plan-390-light.png) | ![A plan at 1440 px](docs/screenshots/plan-1440-light.png) |

## What it is, and who it is for

Small shops, school-uniform suppliers, phone and appliance dealers and solar sellers already sell "lipa mdogo mdogo" on trust and a notebook. This is the notebook made explicit: the attendant sets up a plan with the customer watching the screen, the customer agrees by typing their own number, pays the deposit and each instalment by M-Pesa prompt, and the owner sees collected money, what is late, and how risky the whole book is.

It is **for a seller allowing deferred payment for its own goods**. It charges **no interest**, does not lend, does no credit scoring, and is **not legal advice**: a business that lends money or charges interest may fall under digital-credit or banking regulation. The only extra cost of paying over time is one flat plan fee in shillings, shown before anything is agreed. Details and non-goals: [docs/PRODUCT.md](docs/PRODUCT.md).

This is a demonstration. Every name, number and shilling is invented, nothing moves real money, and a real shop needs its own till or paybill through Daraja Go Live.

## Try this (about five minutes)

1. Sign in as **Attendant**. New plan: Amina Demo, smartphone (KES 18,000), the phone plan (20% down, 6 weekly instalments). Read the agreement, type her number (0700 000 101), confirm.
2. Sign in as **Customer (Amina)**. She already has a solar-kit plan waiting for its deposit, and the phone plan you just made is there too. Open one and pay the deposit by prompt. Watch "Confirming" turn into "Paid".
3. Sign in as **Owner**. Move the labelled **demo clock** forward ten days. See the grace days pass and one capped late fee appear.
4. As Attendant, ask to move a due date. As Owner, approve it in the Inbox. The old dates stay on record.
5. As Owner, open Today: portfolio at risk in three late buckets, as shillings and percentages.
6. Ask for an early settlement, approve it, pay the exact amount, print the completion certificate.

The demo state is **per visitor**, kept in your browser. **Reset demo** (in the demo bar) restores the starting data.

## How it works

```
 browser tab
 ┌──────────────────────────────────────────────────────────────────────────┐
 │  web/  (plain TypeScript DOM, hash routes, no framework)                 │
 │     │  fetch('/api/...')                                                 │
 │     ▼                                                                    │
 │  runtime shim: answers /api/* in the page ──► server/app.ts (Hono)       │
 │                                                  │ roles, CSRF, idempotency
 │                                                  ▼                       │
 │              server/domain/*  ──►  shared/*  (pure: schedule, allocation,│
 │                  │                  late fee, settlement, risk)          │
 │                  ▼                                                       │
 │        SQLite (sql.js, WebAssembly) ──► file kept in IndexedDB           │
 │                  ▲                                                       │
 │  gateway client ─┴─ in-browser simulator (default) | mock gateway | sandbox
 └──────────────────────────────────────────────────────────────────────────┘
```

The server code is the code a Node or Cloudflare Worker deployment would run. In the demo only three things differ: the SQLite handle (WebAssembly instead of `node:sqlite`), the cookie jar, and how a request reaches the app. The rules are therefore tested against real SQLite, twice: Node's built-in driver and the browser's sql.js build.

**Main flow.** `quote` (writes nothing; returns the terms, a plain-language summary and its SHA-256) → the customer types their phone number → `create` must echo that hash, so what the customer saw is what is agreed. A prompt is requested with an idempotency key stored before the gateway is called; the page shows _Confirming_ until the gateway itself says `succeeded`; only then is the money recorded, allocated (late fees first, then the oldest instalment, then the excess by shop setting), receipted with a gapless number and journalled. A day job charges late fees at the Nairobi midnight cut-off, once per instalment, within both caps.

Design decisions with their trade-offs: [docs/DECISIONS.md](docs/DECISIONS.md). Threat model and ASVS L1 checklist: [docs/THREATS.md](docs/THREATS.md).

## Run it locally

```bash
git clone https://github.com/Victor-Wambua/lipa-mdogo.git
cd lipa-mdogo
npm ci
npm run dev          # http://localhost:5271
npm run check        # lint, format check, types, tests
npm run build && npm run preview   # the production build at http://localhost:4271
```

Node 22.13 or newer.

## Tests

```bash
npm test                       # unit, property, integration (real SQLite) and API tests
npm run test:sqljs             # the same tests on the browser's SQLite build
npm run test:coverage          # coverage of shared/ and server/
npm run test:e2e               # Playwright: flows, layout at every width, axe, keyboard, security
npm run screenshots            # regenerates docs/screenshots
npm run measure                # bundle sizes and load/interaction timing (needs a running preview)
npm run lighthouse             # Lighthouse, mobile profile (needs a running preview)
```

If Playwright's bundled Chromium does not match, set `CHROME_PATH` to a Chrome for Testing binary. CI never calls a live gateway; the browser tests block the gateway hosts.

## What is verified and what is not

The full table with evidence labels is [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md). In short:

| Area                                                                        | Status                                                                                       | Evidence                                                      |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Schedule, allocation, late-fee cap, settlement, reschedule, risk arithmetic | Verified by script                                                                           | property tests in `tests/` (see ACCEPTANCE T1, T2)            |
| Ledger, receipts, append-only rows, idempotency, races                      | Verified by script                                                                           | integration, model-based and concurrency tests on real SQLite |
| Roles, CSRF, lockout, headers                                               | Verified by script                                                                           | `tests/http.test.ts`, `tests/admin.test.ts`                   |
| Core flows, layout at nine widths, light and dark, axe                      | Verified by script in Chromium; flows also in Firefox and WebKit                             | `e2e/` and CI                                                 |
| Performance and Lighthouse (lab)                                            | Measured                                                                                     | `docs/evidence/`                                              |
| Physical phones, tablets, Samsung Internet, screen readers                  | **Not verified**                                                                             | owner checklist in ACCEPTANCE                                 |
| The mock gateway over the internet                                          | Contract-tested against a fake `fetch`; **not exercised live by the builder**                | `tests/gatewayClient.test.ts`                                 |
| The Safaricom sandbox                                                       | **Not exercised.** Opt-in only; the owner tests it with their own phone                      | UI gate and tests                                             |
| Production use                                                              | **Not claimed.** A real shop needs a live till or paybill and its own data-protection duties | PRODUCT.md                                                    |

## Failure modes

| What goes wrong                                         | What happens                                                                                                                                                   |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network drops, or the gateway is slow, before an answer | The request stays "creating". Retrying reuses the same idempotency key, so the customer cannot be charged twice.                                               |
| The success callback never arrives                      | The prompt times out after 90 s, nothing is recorded, and the customer may try again. If a late success arrives within 45 s it goes to the Inbox for a person. |
| The same success arrives twice                          | Recorded once: unique by gateway payment id and by M-Pesa receipt.                                                                                             |
| The success arrives late, or the gateway flags it       | Never applied automatically. It waits in the Inbox with plain next steps.                                                                                      |
| The browser reloads mid-payment                         | The pending request is listed again and resumes polling.                                                                                                       |
| Double tap on Pay or on Confirm                         | One idempotency key per body: one payment, one plan.                                                                                                           |
| Two staff act at once                                   | One wins; the other is told it was decided or already exists. Database triggers back this up.                                                                  |
| A payment arrives after the plan is complete            | Held as a visible credit and raised to the owner; never lost, never silently applied.                                                                          |
| A payment at exactly the day boundary                   | On time until 23:59:59 Nairobi on the last grace day; late from 00:00. Tested.                                                                                 |
| A reschedule after a late fee                           | The fee stays and is not charged twice for the same instalment.                                                                                                |
| Storage is full or blocked                              | The demo runs in memory and says so in the footer.                                                                                                             |
| The clock is wrong                                      | Business time is injected; the demo clock is labelled and moves forward only.                                                                                  |

## Limits and non-goals

No interest, credit scoring, bureau reporting, lending, repossession workflow, real SMS or real money. Reminders are drafts shown as "would be sent". One shop, one currency. See [docs/PRODUCT.md](docs/PRODUCT.md).

## Roadmap

A scheduled day job on a server, one-time codes for the customer's agreement, a Kiswahili translation, customer data export and deletion, and real reminders behind a provider interface. See "What I would change with more time" in [docs/DECISIONS.md](docs/DECISIONS.md).

## Licence

MIT. See [LICENSE](LICENSE). Documents: [Product](docs/PRODUCT.md), [Decisions](docs/DECISIONS.md), [Threats](docs/THREATS.md), [UX review](docs/UX-REVIEW.md), [Acceptance](docs/ACCEPTANCE.md), [Operations](docs/OPERATIONS.md).
