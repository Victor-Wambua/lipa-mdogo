# Case study: Lipa Mdogo

## Problem

Small shops already sell on instalments, with a notebook and trust. The schedule lives in someone's head, chasing is by phone, the customer cannot see what is left, and the owner cannot tell ten overdue plans from fifty. Late payments are punished inconsistently, which customers feel as unfair and shops cannot defend. The brief was to make that practice explicit and fair without becoming a lender: a deposit, a schedule, grace days, one flat late fee with caps, payment by M-Pesa prompt, and an honest view of who is behind.

## Constraints

- **Not a lender.** The only extra cost is one flat plan fee in shillings; no interest, no compounding, ever. The app cannot even express an APR. Not legal advice.
- **No real money, no real people.** Everything is invented; the gateway is the owner's mock; the Safaricom sandbox is opt-in.
- **No server to host.** The demo had to run with no installation, per visitor, and still be the real code.
- **Phones first.** The counter flow at 360 px with the customer watching; low data; patchy power.
- **Say what is verified.** Evidence labels, not adjectives.

## Key decisions and trade-offs

(Full records in [DECISIONS.md](DECISIONS.md).)

1. **Run the real server in the browser.** The Hono app, the SQL schema and the domain code are the same files a Node or Worker deployment would use; SQLite is WebAssembly behind a small interface. The price is a 340 KB gzipped WebAssembly file, so first load is above the 300 KB budget (a documented miss), and a Reset control because state is per visitor.
2. **Pure functions for every rule that can be pure.** Schedule generation, allocation, the late-fee cap, release, settlement, reschedule and the risk buckets take integers and dates and return integers and dates. That is what made property tests cheap: 1,000 random plans per run check that the deposit and instalments equal the total exactly, that the remainder lands only on the last instalment, and that month ends and leap years behave across every start date in four years.
3. **The late fee is decided by position at a cut-off, not by who clicked first.** A fee is charged when an instalment was unpaid at 00:00 Nairobi after its last grace day. Running the day job daily or once at the end gives the same fees (a test). A payment at 23:59:59 is on time; at 00:00:00 it is late (a test). The first design assessed fees "on read", which makes a GET change money; it was dropped on day one.
4. **Caps enforced in two places.** The pure function limits each fee; database triggers refuse a fee above either cap, a fee on a deposit, a fee on a fee, and a second fee on one instalment. A property test and a hand-written insert both cannot beat the rule.
5. **Agreed terms are never edited; due dates are versioned.** `schedule_items` hold immutable amounts; a reschedule adds a version with new dates and keeps the old. "What was agreed" is always answerable.
6. **The agreement is what was shown.** The quote returns the summary and its SHA-256; creation must echo it, so a template edited a second earlier cannot silently change what a customer agreed.
7. **Anything unsafe goes to a person.** `needs_review`, late successes and money that arrives after a plan is complete are never auto-applied.

## What went wrong, and how it was found

- **A test helper hid a failed sign-in.** The first browser tests waited for `#page-title`, which exists on the sign-in page too, so they continued before signing in and then "failed" in odd places. It was found when a focus-ring test listed the sign-in buttons as the page's tab stops. The helper now waits for the Sign out button.
- **A "wait until ready" that was always true.** `waitForFunction(async () => ...)` returns a Promise, which is truthy, so the offline test went offline before the service worker had cached anything. Fixed with an explicit poll; the same trap sits in the sibling project's pattern.
- **A prefilled link refused to quote.** `#/new?customer=..` read its select elements by id before the page had attached them. Found by the keyboard-only test, fixed by reading the controls directly.
- **Everything was too tall on a phone.** A schedule as eight stacked cards made the plan unreadable at 390 px. Short tables of numbers now stay tables at every width, in a smaller type.
- **200% text size overflowed one legend** at 320 px. Found by the reflow test, fixed in the risk legend.
- **Main-thread time.** Lighthouse first scored performance 75 because seeding 63 days of history ran in a few long tasks (total blocking time 1,290 ms on the lab's slowed CPU). Yielding to the main thread between days cut it to 30 ms and the score to 100.
- **A resize loop only WebKit reported.** The navigation bar and the table layout both changed layout inside their own `ResizeObserver` callback. Chromium and Firefox stayed quiet; WebKit raised a page error in CI on one run. Both now apply the change on the next frame.
- **A shared port.** Other builders were using Vite's default preview port, so this project moved to its own ports to be sure tests hit its own build.
- **A dependency licence.** Lighthouse 13 brings in a build plugin under a fair-source licence. It is a measurement tool that never ships; it is listed as a dev-only exception with the reason instead of being hidden.

## Results (measured, not invented)

Numbers and their labels are in [ACCEPTANCE.md](ACCEPTANCE.md). Headline figures: see the table there for test counts, coverage, axe, Lighthouse and load times. Anything not measured on a physical device is marked not verified.

## What I would do next

1. A scheduled day job on a server with a missed-day alert.
2. A one-time code to the customer's phone as the agreement, not a typed number.
3. A Kiswahili translation (the copy is already in one module).
4. Real reminders behind a provider interface, with consent captured.
5. Customer data export and deletion under the Data Protection Act.
6. A usability session with two shop attendants and a customer, to replace the hypotheses in the UX review with measurements.
