# Product definition: Lipa Mdogo

Written before the code. Where this document and the code disagree, the code is wrong or this file needs a
change with a reason in [DECISIONS.md](DECISIONS.md). Nothing here has been validated with real shops or real
customers; every such statement is marked **assumption**.

## 1. Problem

Small shops, school-uniform suppliers, phone and appliance dealers and solar sellers already sell "lipa mdogo
mdogo" (pay a little at a time) on trust and a notebook. What goes wrong today:

- **The schedule lives in someone's head.** The attendant who agreed it is off on Tuesday. The owner finds out
  what was promised when the customer shows up, or does not.
- **Chasing is by phone call**, after the fact, with no list of who is behind and by how much.
- **The customer cannot see what is left.** Disputes are about what was agreed, not about money.
- **The owner cannot tell whether the shop carries ten overdue plans or fifty**, so cannot tell whether
  the credit it is giving is a sales tool or a slow leak.
- **Late payments are punished inconsistently**: a fee one week, nothing the next, sometimes compounding, sometimes
  made up on the spot. Customers feel it as unfair; shops cannot defend it.

## 2. Users and context

| Who                                           | Device and context                                                   | Needs                                                                                      |
| --------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Shop owner or manager (English and Kiswahili) | Phone in the shop, laptop at home; patchy data; shared counter phone | Who is behind, how much money is at risk, approve changes, decide defaults                 |
| Sales attendant                               | Counter phone, customer standing there, 360 px wide, one hand        | Set up a plan in under two minutes with the customer watching the screen; take the deposit |
| Customer                                      | Own low-end Android, data bundles, M-Pesa prompt                     | See what is due and when in plain words; pay by prompt; keep a receipt; ask to move a date |
| Viewer (accountant, silent partner)           | Laptop                                                               | Read-only dashboard and statements                                                         |

Situation of use: a counter conversation (create and agree), the customer's phone on a due date (pay), the
owner's phone on a Monday morning (who is behind). Power cuts and lost data are normal, so the app opens
offline after the first visit and never loses a payment that the gateway confirmed.

## 3. Jobs to be done

1. When a customer cannot pay cash price today, I want to agree a deposit and a schedule they can see and
   understand, so we do not argue about it later.
2. When a payment is due, I want the customer to pay by M-Pesa prompt and be told it is received, so I do not chase.
3. When someone falls behind, I want the same fair rule applied to everyone, so I can defend it.
4. When the customer asks for more time or wants to finish early, I want a decision and an exact figure, so I do
   not improvise.
5. When I look at the shop on Monday, I want to know what is overdue and how risky the book is.

## 4. Core flows

Each flow lists the happy path and the failures designed for first.

### F1. Set up (owner)

Shop details, products (name, cash price), plan templates (deposit percentage, number of instalments, weekly or
monthly, grace days, flat plan fee, late fee rule with caps, release rule, overpayment rule), customers
(synthetic). _Failures:_ a duplicate customer phone is refused and names the existing customer; a template with
a cap above the guardrail is refused with the reason; prices that are not whole shillings are refused beside the field.

### F2. Create a plan at the counter (attendant)

Pick customer, product, template. The screen shows, before anything is agreed: **cash price, plan fee, total to
pay, extra cost of paying in instalments (a number), deposit, each instalment and every due date, grace days,
late fee and its caps, release rule**. The customer types their phone number to confirm; the agreement summary
is stored with a hash of exactly what was shown. _Failures:_ terms changed between quote and confirm (hash
mismatch, start over, nothing created); wrong phone typed (refused); double tap on Confirm (same idempotency key,
one plan); two attendants confirm the same customer and product at once (second sees "already exists").

### F3. Pay the deposit and instalments by prompt (customer or attendant at the counter)

A prompt goes to the customer's phone for an amount the customer chooses (up to what is owed). The screen says
**confirming** until the gateway has verified the result (10 to 30 seconds), never "paid" early. A payment is
allocated by a fixed rule (late fees first, then the oldest unpaid instalment, then later ones; excess is
applied to the final instalments or held as a visible credit, by shop setting). _Failures:_ prompt cancelled,
wrong PIN, timeout (nothing recorded, try again); success arrives late or flagged `needs_review` (goes to the
exceptions queue, never auto-applied); the same success delivered twice (recorded once); reload mid-payment
(resumes); gateway slow or unreachable (same idempotency key on retry, no second charge); a payment that
arrives after the plan is complete (held as a credit and queued for the owner); a payment on the due date at
the Nairobi day boundary (on time if before 00:00 Nairobi, tested).

### F4. Reminders (simulated)

A "due soon" and an "overdue" message are drafted from editable templates and shown as **would be sent**. They
are never sent: there is no SMS integration.

### F5. Late fees and grace

After the grace days a flat late fee is added **once per missed instalment**, capped per instalment and in
total. A late fee never earns a late fee. The assessment is a day-end job, idempotent, and decided by the
position at Nairobi midnight, not by who clicked first.

### F6. Reschedule and early settlement

The customer asks; the attendant records the request; the **owner** decides. A reschedule creates a new
schedule version and keeps the old one. Early settlement shows the exact amount and waives unpaid plan fee only
if the shop's setting says so. _Failures:_ a request on a day that has since passed is refused; a settlement
quote is valid for the day it was approved and a payment after that is simply applied, no waiver.

### F7. Item release and default

The shop picks one rule: **release on deposit**, **after half paid** or **on completion**. The plan shows the
release state. If payments stop, the owner can mark the plan **defaulted** with a reason, which stops fees and
reminders and produces a **hand-back note**. There is no repossession workflow.

### F8. Owner dashboard

Collected today, this week, this month; due this week; overdue amount and plans; **portfolio at risk** in
buckets (1 to 7, 8 to 30, over 30 days late) as numbers and percentages; collection rate against schedule;
plans by state; exceptions needing a person.

### F9. Receipts and statements

Gapless numbered receipts; a customer statement (schedule, paid, remaining); a completion certificate. All
printable.

## 5. Scope and non-goals

In scope: the flows above, three staff roles and a customer role, a double-entry journal, an audit log, a labelled
demo clock, a demo that runs per visitor in the browser.

**Non-goals, and why:**

- **No interest.** The only extra cost of paying over time is one flat plan fee in shillings, shown up front,
  never compounding. A business that lends money or charges interest may fall under digital-credit or banking
  regulation. This app is for a seller allowing deferred payment for its own goods. Not legal advice; confirm
  with a professional.
- No credit scoring, no credit-bureau reporting, no lending.
- No repossession or collection workflow: the app produces a note, a person does the rest.
- No real SMS (reminders are drafts), no real money, no real personal data.
- No multi-shop, no multi-currency, no inventory.
- No production claim: a real shop needs its own till or paybill through Daraja Go Live.

## 6. Assumptions and risks (all unvalidated)

| #   | Assumption                                                                                     | How I would validate it                                              |
| --- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| A1  | Shops that sell on instalments already have a rule of thumb for deposit and number of weeks    | Sit with five shops for a day, copy their notebook pages             |
| A2  | Customers will read a six-line summary before agreeing if it is on the screen in front of them | Watch ten counter sessions; count how many scroll or ask             |
| A3  | A flat late fee with a small cap is seen as fairer than an improvised one                      | Ask customers and owners to rank three rules                         |
| A4  | Owners care about "who is more than 30 days late" more than any other number                   | Interview; see which number they check first                         |
| A5  | A typed phone number is enough proof of agreement for the shop's purposes                      | Ask a lawyer; likely not enough in a dispute                         |
| R1  | Risk: an owner reads the app's late fee as legal advice                                        | Say plainly it is not; link to the guidance in the app               |
| R2  | Risk: instalment sales to the poor can become a debt trap                                      | Caps are mandatory; reminders are drafts; the owner decides defaults |

## 7. Success measures (hypotheses, not results)

- Time for an attendant to create a plan from the customer's arrival at the counter: under 2 minutes (H1).
- Share of instalments paid on or before the due date: tracked as "collection rate against schedule" (H2).
- Disputes about "what was agreed": zero, because the agreement summary is printed and stored (H3).
- Owner time to answer "how many plans are over 30 days late?": under 15 seconds (H4).

## 8. Regulatory and ethical notes

- **Data Protection Act 2019:** collect the minimum (a name, a phone number held as a keyed hash and a masked
  copy, no ID numbers, no addresses). A real shop becomes a data controller and needs consent from the customer,
  a stated retention period, a way to export and delete, and likely a registration with the Data Protection
  Commissioner. The demo's data is invented. Not legal advice; confirm with a professional.
- **Fair treatment:** fees are flat, capped, disclosed before agreement, and never compounding; the owner, not
  the software, decides to default a plan; reminders are polite drafts.
- **Not a lender.** See non-goals.
- **Tax and accounting:** the journal is a tool for the shop's own records; it is not tax advice.
