# Threat model (STRIDE-lite)

Scope: the app as a real deployment would run it (server code, SQLite, gateway) and as the demo runs it (the same
code in the page). The demo has no secrets and no real money; where the demo differs, it says so.

## Assets

1. The money record: payments, allocations, fees, waivers, credits, journal, receipts.
2. The agreed terms of each plan (what the customer saw and typed).
3. Customer identity: name, masked phone, phone hash.
4. Staff credentials and sessions.
5. Gateway access (a secret key in a real deployment; the public demo key in the demo).

## Actors

Customer; attendant at the counter; owner; viewer; a hostile outsider with a link; a curious customer with
DevTools; a dishonest insider (attendant); the gateway or network misbehaving.

## Abuse cases and mitigations

| #   | Abuse                                                                                                                | Mitigation                                                                                                                                                                | Proof                                              |
| --- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| T1  | **Replayed callback / duplicate success** credits twice                                                              | Recording is keyed by gateway payment id (`UNIQUE source_ref`) and M-Pesa receipt; poll is idempotent                                                                     | `tests/payRequests.test.ts` duplicate success      |
| T2  | **Double submit** (double tap, retry after timeout)                                                                  | `Idempotency-Key` on every create; pay request row with its key committed before the gateway call; one request in flight per plan                                         | `tests/http.test.ts`, `tests/payRequests.test.ts`  |
| T3  | **Race on one resource** (two staff confirm the same plan, two payments on one instalment, two settlement approvals) | `BEGIN IMMEDIATE` transactions; unique constraints on fee per instalment and on request decision; triggers cap allocations                                                | `tests/concurrency.test.ts`                        |
| T4  | **Tampered amounts** (client sends a different price, deposit, fee, or payment amount)                               | Client sends ids only; the server computes terms; the quote hash binds the summary; payment amount compared with the gateway's amount; sandbox charge is a fixed KES 1    | `tests/plans.test.ts`, `tests/payRequests.test.ts` |
| T5  | **Enumeration** of plans or customers                                                                                | Customer role is scoped to own plans on every read; IDs are not secrets so every route checks ownership; sign-in errors are identical for unknown user and wrong PIN      | `tests/http.test.ts`                               |
| T6  | **Rate-limit evasion** on sign-in                                                                                    | 5 failures then lockout, doubling to 15 minutes, keyed by username; dummy hash on unknown users so timing does not reveal them                                            | `tests/http.test.ts`                               |
| T7  | **Insider misuse**: attendant waives a fee, defaults a plan, edits a price after agreement                           | Waive, default, reschedule approval, settlement approval are owner-only on the server; agreed versions are append-only; every action in the audit log with actor and role | `tests/http.test.ts`, `tests/plans.test.ts`        |
| T8  | **Late-fee abuse** (fees on fees, fees above cap, fee on a rescheduled date twice)                                   | Pure cap function, unique fee per instalment, guardrail on the total cap, property tests                                                                                  | `tests/lateFee.test.ts`                            |
| T9  | **Never marked paid on a callback alone**                                                                            | `succeeded` from the gateway's own payment object is the only trigger; mismatched amount or reference becomes `needs_review`                                              | `tests/payRequests.test.ts`                        |
| T10 | **Late or unclear success** applied automatically                                                                    | Goes to the exceptions queue; a person applies or dismisses with a note                                                                                                   | `tests/payRequests.test.ts`                        |
| T11 | **Stored XSS** via a customer or product name                                                                        | No `innerHTML` anywhere (lint rule); text nodes only; CSP with no inline script                                                                                           | `eslint.config.js`, `e2e/security.spec.ts`         |
| T12 | **CSRF** on state change                                                                                             | Same-origin check on `Origin`, per-session CSRF token header, `SameSite=Strict` cookie                                                                                    | `tests/http.test.ts`                               |
| T13 | **Session theft on a shared counter phone**                                                                          | Idle lock after 15 minutes, session max 12 hours, logout deletes the server session                                                                                       | `tests/http.test.ts`                               |
| T14 | **Clock abuse**: moving the demo clock to dodge fees                                                                 | Demo clock only exists when the app runs in demo mode; moves forward only; labelled on screen; recorded in the audit log                                                  | `tests/lifecycle.test.ts`                          |
| T15 | **Receipt tampering / gaps**                                                                                         | `receipts` append-only with a unique number; assigned inside the payment transaction; gap check in `verifyBooks`                                                          | `tests/plans.test.ts`                              |
| T16 | **Sandbox misuse**: a real prompt to someone's phone                                                                 | Opt-in behind an acknowledgement that is never stored, flat KES 1, no phone prefill; CI blocks the host                                                                   | `tests/payRequests.test.ts`, `e2e/fixtures.ts`     |
| T17 | **Oversized body, bad JSON, unknown fields**                                                                         | 1 MB cap, allow-listed fields (`only()`), typed validators, safe error messages                                                                                           | `tests/validate.test.ts`                           |

## Residual risk

- **Demo is a browser.** The visitor can edit the database in DevTools. That is acceptable for per-visitor demo
  data and is not acceptable in production; a real deployment keeps the same code on a server where the visitor
  cannot reach the file.
- **A typed phone number is weak agreement evidence.** See ADR and PRODUCT A5.
- **Session cookie** in the demo is held by the page (the demo has no network round trip); a real deployment
  uses an `HttpOnly` cookie. Stated in `web/src/runtime/cookies.ts`.
- **PBKDF2** at 600,000 iterations (OWASP guidance for PBKDF2-HMAC-SHA256). Measured here: one hash takes about 52 ms in Node 26 on the builder laptop (five runs: 51 to 55 ms), and sign-in to the first dashboard paint took 247 ms unthrottled and 282 ms with the CPU slowed 4x in headless Chrome (`docs/evidence/performance.json`), because Web Crypto runs off the main thread. On a Cloudflare Worker free plan (10 ms CPU) this cost would not fit; a Worker deployment would need a lower, measured value or a platform hash. Not deployed, so not measured there.
- **Gateway key.** The static demo uses the gateway's public demo key by design (capped payments for the demo
  merchant). A real deployment keeps a secret key on the server only.

## OWASP ASVS Level 1 items checked

| ASVS area          | Item                                                                                            | Where it is proven                     |
| ------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------- |
| V2 Authentication  | PINs stored only as salted PBKDF2-SHA256 hashes; lockout with back-off; generic failure message | `server/auth.ts`, `tests/http.test.ts` |
| V3 Session         | Server-side session, expiry, idle timeout, logout invalidates                                   | `tests/http.test.ts`                   |
| V4 Access control  | Role check on every route and a scope check on every record                                     | `tests/http.test.ts`                   |
| V5 Validation      | Typed, allow-listed input; whole-shilling amounts; size limit                                   | `tests/validate.test.ts`               |
| V7 Errors/logging  | Safe messages; audit log without phone numbers or secrets                                       | `tests/http.test.ts`                   |
| V8 Data protection | Minimal customer data; masked phone; keyed hash                                                 | `tests/seed.test.ts`                   |
| V10 Malicious code | No third-party runtime scripts; CSP                                                             | `docs/evidence/headers.txt`            |
| V12 Files          | No uploads                                                                                      | n/a                                    |
| V13 API            | Same-origin and CSRF; `Idempotency-Key` on creates                                              | `tests/http.test.ts`                   |
| V14 Config         | Security headers on every server response; `.env*` ignored; secret scan in CI                   | `docs/evidence/headers.txt`, CI        |
