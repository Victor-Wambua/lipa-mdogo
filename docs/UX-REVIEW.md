# UI and UX review

A written review against the quality bar, by the builder, from the browser tests and the screenshots in `docs/screenshots/` (regenerate with `npm run screenshots`). It is **not** a usability test: no real shop attendant or customer has used it. Where this document says "hypothesis", nobody measured it. The lead's independent pass is recorded in [ACCEPTANCE.md](ACCEPTANCE.md), section 3.

## 1. Nielsen's ten heuristics

| #   | Heuristic                                           | Where it is met                                                                                                                                                                                                                    | Where it is weak                                                                                                            |
| --- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | Visibility of system status                         | A pay request shows "Confirming with M-Pesa" with the reference and phone mask (`state-confirming`), then "Paid" with the receipt. The demo bar always shows the demo date. A toast and a live region announce every save.         | The day job is silent in a real deployment: nobody is told a day was missed (ADR "more time" item 1).                       |
| 2   | Match with the real world                           | "Lipa mdogo" vocabulary in plain words: deposit, instalment, grace days, plan fee, late fee. A paper-like agreement and receipt. Dates as "Sat 5 Dec 2026", money as `KES 2,500`.                                                  | "Release of the goods" and "portfolio at risk" are shop-finance terms; each has a one-line explanation beside it.           |
| 3   | User control and freedom                            | The counter flow can go back to the choice at any time; nothing is saved until the customer confirms. Requests wait for the owner and can be rejected.                                                                             | A default and a waived fee cannot be undone in the app (stated before the owner confirms). Reset demo is the only way back. |
| 4   | Consistency and standards                           | One table component, one form component, one dialog, one status vocabulary (word plus shape plus colour).                                                                                                                          | The ladder squares are new vocabulary; each has a screen-reader label and the plan page carries the same facts as a table.  |
| 5   | Error prevention                                    | The server computes every amount; the quote hash stops a changed price being agreed; the customer's own typed number must match; the pay form refuses over-owed and over-cap amounts before sending; one idempotency key per body. | A typed phone number is weak proof of agreement (PRODUCT A5).                                                               |
| 6   | Recognition rather than recall                      | Pick lists for customer, item and plan; the next payment and its date sit under the totals; the pay form offers "Due now" and "Everything".                                                                                        | The counter flow needs seven interactions (section 2).                                                                      |
| 7   | Flexibility and efficiency                          | A deep link pre-fills the quote (`#/new?customer=..&product=..&template=..`); keyboard-only flow works; "What if I pay KES X" shows where money goes.                                                                              | No saved favourites or barcode scan for the item.                                                                           |
| 8   | Aesthetic and minimalist design                     | Numbers first on money screens; hairline rules; one accent; short tables stay tables on a phone.                                                                                                                                   | The owner dashboard is long on a phone (about 2.5 screens).                                                                 |
| 9   | Help users recognise, diagnose, recover from errors | Errors say what happened and what to do, beside the field (`state-form-errors`, `state-wrong-phone`); a held payment lists numbered next steps.                                                                                    | The "could not load" page offers only Try again.                                                                            |
| 10  | Help and documentation                              | "Try this" steps in the demo bar; an explanation under each late fee rule; the agreement lists every rule in the customer's words.                                                                                                 | No in-app glossary.                                                                                                         |

## 2. Task success: steps counted

Counted as taps or typed fields from the first screen. Time figures are **hypotheses**, not measurements.

| Flow                                         | Steps                                                                                                                                           | Hypothesis                                              |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Counter: create a plan                       | Open New plan (1) · choose customer, item, plan (3) · Show the agreement (1) · customer types their number (1) · tick (1) · confirm (1) = **8** | Under 2 minutes with a customer who has read the screen |
| Pay the deposit (customer)                   | Open plan (1) · phone (1) · Send the prompt (1) = **3**, then approve on the phone                                                              | About 40 seconds including the 10 to 30 s confirmation  |
| Move a due date                              | Ask (1) · choose payment (1) · Send (1); owner: Inbox (1) · Approve (1) · Approve (1) = **6** across two people                                 | Under 1 minute each side                                |
| Early settlement                             | Ask (2) · owner approves (3) · customer pays the exact amount (3) = **8**                                                                       | About 2 minutes                                         |
| Owner: how many plans are over 30 days late? | Open Today: **0 further steps**; the bucket row reads "Over 30 days late, 1 plan, KES 11,560, 13.2%"                                            | Under 15 seconds                                        |

## 3. States

Every state below has a screenshot at 390 and 1440 px in light and dark (`docs/screenshots/`). Names are `<state>-<width>-<scheme>.png`.

| State                    | Where                                                                                                       | Screenshot                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| First use, sign-in       | Sign-in page with the demo accounts                                                                         | `signin`                                 |
| Empty                    | Plans search with no result; inbox with nothing waiting; customer with no plan                              | `state-no-results`, `inbox`              |
| Loading                  | A boot message while the database starts; the pay panel while sending                                       | `state-confirming`                       |
| Success                  | Paid with the receipt link                                                                                  | `state-paid`                             |
| Partial                  | A part-paid instalment is marked in the ladder and the schedule                                             | `plan`, `plan-defaulted`                 |
| Error                    | Field errors with a count and focus on the first; wrong confirmation number; over-cap and over-owed amounts | `state-form-errors`, `state-wrong-phone` |
| Needs a person           | A success M-Pesa did not confirm, then the exceptions queue                                                 | `state-needs-review`, `inbox-exceptions` |
| Offline                  | The app opens offline after one visit (browser test); sending a prompt offline says so                      | `e2e/security.spec.ts`                   |
| Long text and many items | A 26-instalment plan is a table of 27 short rows; names wrap; text 200% reflows to 320 px (browser test)    | `plan`                                   |
| Session expiry           | "You were signed out after a few minutes of no activity" on the sign-in page                                | `tests/http.test.ts` (API), sign-in copy |
| Forbidden                | A role opening a page it may not                                                                            | `state-forbidden`                        |
| Documents                | Agreement, receipt, statement, certificate, hand-back note; print styles                                    | `doc-*`                                  |

## 4. Content design

- Plain, concrete, short sentences; one voice; no exclamation marks; no "seamless", "powerful", "effortless". Copy lives in `web/src/strings.ts`; the agreement text is built by `shared/agreement.ts` because it is stored and hashed.
- Errors name the thing and the next step: "That number does not match the customer’s number on file. Ask the customer to type their own number."
- Amounts are `KES 1,250` with tabular figures; dates are Nairobi dates such as `5 Dec 2026`; instants end with `EAT`.
- A late fee is never described as interest; the extra cost is a number ("Extra cost of paying in instalments: KES 600").

## 5. Forms

Visible labels (no placeholder-as-label); hints under labels; validation on blur and on submit; input kept when something is wrong; focus moves to the first invalid field and a count is announced; the submit button is disabled while saving; one idempotency key per distinct body so a double tap cannot create twice; `inputmode`, `autocomplete="off"` for money and phones (the shop and customer are never the user's own details), `enterkeyhint` set. Nothing is asked that is not used: no ID number, no address, no email.

## 6. Feedback and safety

Every action answers at once with a toast, a live-region announcement or a state change. Destructive and irreversible actions (default, cancel, waive, reset demo) open a dialog that says what happens and what cannot be undone. Dialogs are native `<dialog>`: focus is trapped, Escape closes, focus returns to the opener (`e2e/keyboard.spec.ts`).

## 7. Information hierarchy

Money screens lead with the number: the plan shows _Still owed_, _Paid so far_ and _Total to pay_ in a large display face above the ladder, then the next payment, then the schedule. Secondary actions (request, waive, documents) are quieter buttons. One spacing and type scale from `tokens.css`. The counter agreement shows the three figures a customer cares about (total, pay today, each instalment) before the sentences.

## 8. Not template-made

| Check                                   | Result                                                                                                                                                                                                                                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No centred gradient hero                | Met: no hero; the first screen after sign-in is the work                                                                                                                                                                                                                                      |
| No row of three identical rounded cards | Met: the dashboard uses ruled rows and a stacked bar; the customer home uses one panel per plan, not a card grid of equals                                                                                                                                                                    |
| No pill badges everywhere               | Met: status is a word with a small square, used where a state matters                                                                                                                                                                                                                         |
| No emoji or dingbats as decoration      | Met                                                                                                                                                                                                                                                                                           |
| No soft shadow on everything            | Met: no shadows; hairline rules                                                                                                                                                                                                                                                               |
| No stock icon rows                      | Met: no icon font at all                                                                                                                                                                                                                                                                      |
| No purple-to-blue gradient              | Met: one deep green accent                                                                                                                                                                                                                                                                    |
| A point of view                         | The **instalment ladder**: one square per payment, in shape as well as colour (filled, double border, hatched, dashed), the same object on the dashboard, the plan page, the customer home and the social preview. Display serif for figures, system text face, tabular numbers, real tables. |

## 9. Accessibility and internationalisation

Accessibility results are in [ACCEPTANCE.md](ACCEPTANCE.md) (A1 to A4). Internationalisation: all UI copy is in one module; numbers, currency and dates use `Intl` with `en-KE`; layouts were checked at 200% text size; a Kiswahili translation is not written.

## 10. Findings from this review, and what was done

| Finding                                                                                                                | Severity                      | Fixed                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The schedule rendered as eight tall cards on a phone, hiding the shape of the plan                                     | Blocking for the counter flow | Yes: short tables of numbers (schedule, fees, payments) now stay tables at every width, in a smaller type; the table is a focusable, named region if it must scroll |
| A pre-filled new-plan link (`#/new?customer=..`) read its selects before they were in the page, so it refused to quote | Blocking                      | Yes: found by the keyboard test; the form now reads its own controls                                                                                                |
| The dashboard repeated "Due in the next 7 days" as a heading and a label                                               | Minor                         | Yes                                                                                                                                                                 |
| The demo bar took about 220 px of a 390 px phone screen                                                                | Moderate                      | Partly: shortened copy; the clock and "Try this" remain visible because the standard requires a banner and a labelled clock                                         |
| A due date suggestion in the request dialog equalled the next instalment's date, which the rules refuse                | Moderate                      | Yes: the suggestion follows the chosen payment                                                                                                                      |
| The pay panel shows its title twice on a phone (the fold summary and its own heading)                                  | Minor                         | Not fixed                                                                                                                                                           |
| At 200% text size the risk legend overflowed at 320 px                                                                 | Moderate                      | Yes: found by the reflow test; the legend now stacks                                                                                                                |
| Owner dashboard is long on a phone                                                                                     | Minor                         | Not fixed                                                                                                                                                           |
| No Kiswahili                                                                                                           | Known                         | Not fixed                                                                                                                                                           |
